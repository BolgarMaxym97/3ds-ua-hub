import { zipSync, type Zippable } from "fflate";
import { describe, expect, it } from "vitest";
import { checkContent, checkImage, checkIps, crc32, sniff } from "../src/validate/content";
import { checkStructure, safeName } from "../src/validate/rules";
import { locateDirectory, readDirectory, ZipError } from "../src/validate/zip";

const TID = "0004000000053F00";
const T = `luma/titles/${TID}`;
const bytes = (text: string) => new TextEncoder().encode(text);
const IPS = new Uint8Array([...bytes("PATCH"), 0x00, 0x10, 0x00, 0x00, 0x02, 0xaa, 0xbb, ...bytes("EOF")]);

// code.ips with one record that writes `data` into the game's code.
const ipsWith = (data: Uint8Array) => new Uint8Array([...bytes("PATCH"), 0x00, 0x10, 0x00, data.length >> 8, data.length & 0xff, ...data, ...bytes("EOF")]);

function zip(files: Zippable): Uint8Array {
  return zipSync(files, { level: 6 });
}

function report(files: Zippable) {
  const archive = zip(files);
  const structure = checkStructure(readDirectory(archive));
  return { archive, structure, errors: structure.issues.filter((i) => i.level === "error").map((i) => i.code) };
}

// The shape of a real release: luma/titles/<TID>/ with romfs, code.ips and an extra folder.
const GOOD: Zippable = {
  [`${T}/romfs/Message/Common.msbt`]: bytes("text"),
  [`${T}/code.ips`]: IPS,
  [`${T}/ua/font.bin`]: bytes("glyphs"),
  [`${T}/locale.txt`]: bytes("EUR EN\n"),
  "README.txt": bytes("how to install"),
};

describe("zip directory", () => {
  it("lists every entry with sizes and CRC", () => {
    const archive = zip({ "a.txt": bytes("hello") });
    const [entry] = readDirectory(archive);
    expect(entry).toMatchObject({ name: "a.txt", size: 5, crc32: crc32(bytes("hello")) });
  });

  it("refuses something that is not a zip", () => {
    expect(() => readDirectory(bytes("not a zip at all, just text"))).toThrow(ZipError);
  });

  it("finds the directory from the tail alone, as the Worker reads it", () => {
    const archive = zip(GOOD);
    const tail = archive.subarray(archive.byteLength - 100);
    const location = locateDirectory(tail, archive.byteLength);
    expect(location.count).toBe(Object.keys(GOOD).length);
  });
});

describe("structure", () => {
  it("accepts a Luma patch and cuts it per title", () => {
    const { structure, errors } = report(GOOD);
    expect(errors).toEqual([]);
    expect(structure.titles).toHaveLength(1);
    expect(structure.titles[0].tid).toBe(TID);
    expect(structure.titles[0].files.map((f) => f.path).sort()).toEqual(["code.ips", "locale.txt", "romfs/Message/Common.msbt", "ua/font.bin"]);
    expect(structure.ignored).toEqual(["README.txt"]);
  });

  it("takes a release folder around luma/ and several regions", () => {
    const { structure, errors } = report({
      [`release/${T}/code.ips`]: IPS,
      "release/luma/titles/0004000000054000/code.ips": IPS,
    });
    expect(errors).toEqual([]);
    expect(structure.titles.map((t) => t.tid).sort()).toEqual([TID, "0004000000054000"]);
  });

  it.each([
    ["titles/<TID>/", `titles/${TID}/code.ips`],
    ["<TID>/", `${TID}/code.ips`],
    ["<TID>/ in a folder", `ua-patch/${TID}/code.ips`],
    ["Luma/Titles in other case", `Luma/Titles/${TID}/code.ips`],
  ])("takes the TID folder as %s", (_, name) => {
    const { structure, errors } = report({ [name]: IPS });
    expect(errors).toEqual([]);
    expect(structure.titles.map((t) => t.tid)).toEqual([TID]);
  });

  it("names files outside the TID folder in one message", () => {
    const { structure } = report({ [`${T}/code.ips`]: IPS, "a/x.bin": bytes("1"), "b/y.bin": bytes("2"), "c/z.bin": bytes("3"), "d/w.bin": bytes("4") });
    const outside = structure.issues.filter((i) => i.code === "OUTSIDE_TITLES");
    expect(outside).toHaveLength(1);
    expect(outside[0].message).toContain("і ще 1");
  });

  it.each([
    ["system title (HOME Menu)", { "luma/titles/0004003000008F02/romfs/a.bin": bytes("x") }, "SYSTEM_TITLE"],
    ["code.bin", { [`${T}/code.bin`]: bytes("x") }, "FORBIDDEN_FILE"],
    ["exefs folder", { [`${T}/exefs/code.bin`]: bytes("x") }, "FORBIDDEN_FILE"],
    ["a CIA by name", { [`${T}/romfs/game.cia`]: bytes("x") }, "FORBIDDEN_TYPE"],
    ["patch files without a TID folder", { "romfs/a.bin": bytes("x"), "code.ips": IPS }, "NO_TID_FOLDER"],
    ["the same inside a release folder", { "release/romfs/a.bin": bytes("x") }, "NO_TID_FOLDER"],
    ["files beside the TID folder", { [`${T}/code.ips`]: IPS, "tools/patcher.py": bytes("x") }, "OUTSIDE_TITLES"],
    ["a root file with no code.ips to read it", { [`${T}/ua.bin`]: bytes("x"), [`${T}/romfs/a.bin`]: bytes("x") }, "UNKNOWN_FILE"],
    ["a root file with an odd name", { [`${T}/my patch.bin`]: bytes("x"), [`${T}/code.ips`]: IPS }, "UNKNOWN_FILE"],
    ["folder with a space", { [`${T}/my folder/a.bin`]: bytes("x"), [`${T}/code.ips`]: IPS }, "BAD_FOLDER"],
    ["neither romfs nor code.ips", { [`${T}/ua/a.bin`]: bytes("x") }, "EMPTY_PATCH"],
    ["names that clash on FAT", { [`${T}/romfs/A.bin`]: bytes("x"), [`${T}/romfs/a.bin`]: bytes("y") }, "DUPLICATE"],
    ["path too long for the record", { [`${T}/romfs/${"a".repeat(200)}.bin`]: bytes("x") }, "PATH_TOO_LONG"],
    ["a zip bomb", { [`${T}/romfs/zeros.bin`]: new Uint8Array(4 * 1024 * 1024) }, "ZIP_BOMB"],
  ])("refuses %s", (_, files, code) => {
    expect(report(files as Zippable).errors).toContain(code);
  });

  it("lets exheader.bin through for the moderator, as metroid-samus-returns-3ds-ua ships it", () => {
    const { structure, errors } = report({ [`${T}/exheader.bin`]: bytes("x"), [`${T}/code.ips`]: IPS });
    expect(errors).toEqual([]);
    expect(structure.issues.map((i) => i.code)).toContain("HAS_EXHEADER");
  });

  it("leaves out a Download Play child, as luigi's-mansion-2-3ds-ua ships one", () => {
    const { structure, errors } = report({
      [`${T}/code.ips`]: IPS,
      "luma/titles/0004000100055F00/romfs/a.bin": bytes("x"),
      "luma/titles/0004000100055F00/romfs/b.bin": bytes("y"),
    });
    expect(errors).toEqual([]);
    expect(structure.titles.map((t) => t.tid)).toEqual([TID]);
    expect(structure.issues.filter((i) => i.code === "CHILD_TITLE")).toHaveLength(1);
  });

  it("reports a system title once, not per file", () => {
    const { structure } = report({ "luma/titles/0004003000008F02/romfs/a.bin": bytes("x"), "luma/titles/0004003000008F02/romfs/b.bin": bytes("y") });
    expect(structure.issues.filter((i) => i.code === "SYSTEM_TITLE")).toHaveLength(1);
  });

  it("refuses a symlink", () => {
    // fflate keeps os and attrs: a Unix symlink is S_IFLNK in the high 16 bits.
    const archive = zipSync({ [`${T}/romfs/link`]: [bytes("/etc/passwd"), { os: 3, attrs: (0o120777 << 16) >>> 0 }] });
    expect(checkStructure(readDirectory(archive)).issues.map((i) => i.code)).toContain("SYMLINK");
  });

  it("refuses an encrypted entry", () => {
    const archive = zip({ [`${T}/code.ips`]: IPS });
    const entries = readDirectory(archive).map((e) => ({ ...e, flags: e.flags | 1 }));
    expect(checkStructure(entries).issues.map((i) => i.code)).toContain("ENCRYPTED");
  });

  it.each(["../evil", "/abs/path", "a/../b", "a\\b", "c:/x", "a/./b", "a//b"])("treats %s as unsafe", (name) => {
    expect(safeName(name)).toBe(false);
  });
});

describe("content", () => {
  it("passes a good patch and warns that code.ips changes the game's code", () => {
    const { archive, structure } = report(GOOD);
    const content = checkContent(archive, structure);
    expect(content.issues.filter((i) => i.level === "error")).toEqual([]);
    expect(content.issues.map((i) => i.code)).toContain("HAS_CODE_IPS");
    expect(content.ipsRecords).toBe(1);
    expect(content.romfsFiles).toBe(1);
  });

  it("finds a game hidden under another name", () => {
    const ncch = new Uint8Array(0x200);
    ncch.set(bytes("NCCH"), 0x100);
    const { archive, structure } = report({ [`${T}/romfs/data.bin`]: ncch });
    expect(checkContent(archive, structure).issues.map((i) => i.code)).toContain("FORBIDDEN_FORMAT");
  });

  // Fantasy Life (Game Shelf #361): code.ips opens /luma/titles/<TID>/ua.bin itself.
  it.each([
    ["ASCII", (path: string) => bytes(path)],
    ["UTF-16", (path: string) => new Uint8Array([...bytes(path)].flatMap((b) => [b, 0]))],
  ])("takes a root file that code.ips reads by an %s path", (_, encode) => {
    const { archive, structure, errors } = report({ [`${T}/code.ips`]: ipsWith(encode(`/luma/titles/${TID}/ua.bin`)), [`${T}/ua.bin`]: bytes("texts") });
    expect(errors).toEqual([]);
    expect(checkContent(archive, structure).issues.filter((i) => i.level === "error")).toEqual([]);
  });

  it("refuses a root file that code.ips does not read", () => {
    const { archive, structure } = report({ [`${T}/code.ips`]: ipsWith(bytes(`/luma/titles/${TID}/ua.bin`)), [`${T}/patch.bin`]: bytes("x") });
    const unknown = checkContent(archive, structure).issues.filter((i) => i.code === "UNKNOWN_FILE");
    expect(unknown).toHaveLength(1);
    expect(unknown[0].message).toContain("patch.bin");
  });

  it("refuses a broken code.ips and a wrong locale.txt", () => {
    const { archive, structure } = report({ [`${T}/code.ips`]: bytes("PATCH\x00\x10"), [`${T}/locale.txt`]: bytes("Ukrainian") });
    const codes = checkContent(archive, structure).issues.map((i) => i.code);
    expect(codes).toContain("BAD_IPS");
    expect(codes).toContain("BAD_LOCALE");
  });

  it("notices a file whose CRC does not match", () => {
    const archive = zip({ [`${T}/code.ips`]: IPS });
    const structure = checkStructure(readDirectory(archive));
    structure.titles[0].files[0].entry.crc32 ^= 1;
    expect(checkContent(archive, structure).issues.map((i) => i.code)).toContain("BROKEN_FILE");
  });
});

describe("helpers", () => {
  it("reads IPS records, RLE included", () => {
    const rle = new Uint8Array([...bytes("PATCH"), 0, 0, 1, 0, 0, 0, 4, 0xff, ...bytes("EOF")]);
    expect(checkIps(IPS)).toBe(1);
    expect(checkIps(rle)).toBe(1);
    expect(checkIps(bytes("PATCH"))).toMatch(/EOF/);
  });

  it("recognises firmware and homebrew", () => {
    expect(sniff(bytes("FIRM...."))).toMatch(/FIRM/);
    expect(sniff(bytes("3DSX...."))).toMatch(/3DSX/);
    expect(sniff(bytes("plain data"))).toBeNull();
  });

  it("checks icon and banner sizes", () => {
    const png = (w: number, h: number) => {
      const b = new Uint8Array(33);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, ...bytes("IHDR")]);
      new DataView(b.buffer).setUint32(16, w);
      new DataView(b.buffer).setUint32(20, h);
      return b;
    };
    expect(checkImage("icon", png(48, 48))).toEqual([]);
    expect(checkImage("banner", png(256, 128)).map((i) => i.code)).toEqual(["IMAGE_SIZE"]);
    expect(checkImage("icon", bytes("GIF89a")).map((i) => i.code)).toEqual(["NOT_PNG"]);
  });
});
