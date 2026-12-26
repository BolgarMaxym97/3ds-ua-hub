// The submissions made from this computer and their tokens: ~/.config/3ds-ua-hub/submissions.json,
// readable by its owner only. A token opens a submission's status and lets an upload go on.

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UploadPart } from "../../worker/src/submission-form";

const KEEP = 50;

// The hub's address and the one it had before: both answer, with the same submissions and tokens.
export const HUB = "https://3ds.uagamehub.com";
const OLD_HUB = "https://3ds-ua-hub.bolgar-maxym.workers.dev";

function sameHub(a: string, b: string): boolean {
  const now = (hub: string) => (hub === OLD_HUB ? HUB : hub);
  return now(a) === now(b);
}

export interface Saved {
  hub: string;
  id: string;
  token: string;
  slug: string;
  title: string;
  version: string;
  created: string;
  form: string; // sha256 of the form: only the very same submission is continued
  uploaded: UploadPart[];
  sent: boolean; // all of it got through
}

export class Store {
  private readonly file: string;

  constructor(private readonly dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "3ds-ua-hub")) {
    this.file = join(dir, "submissions.json");
  }

  // Newest first.
  async list(hub: string): Promise<Saved[]> {
    return (await this.read()).filter((s) => sameHub(s.hub, hub));
  }

  async save(entry: Saved): Promise<void> {
    const rest = (await this.read()).filter((s) => s.id !== entry.id || !sameHub(s.hub, entry.hub));
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify([entry, ...rest].slice(0, KEEP), null, 2), { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, this.file);
  }

  private async read(): Promise<Saved[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    try {
      const saved = JSON.parse(text) as unknown;
      if (Array.isArray(saved)) return saved as Saved[];
    } catch {
      /* said below */
    }
    // never overwritten: it may hold tokens
    throw new Error(`Файл ${this.file} пошкоджено. Виправте або перейменуйте його.`);
  }
}
