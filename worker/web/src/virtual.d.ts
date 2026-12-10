// Made at build time by web/skills-zip.ts.
declare module "virtual:skills" {
  const skills: { url: string; size: number; updated: string; skills: string[] };
  export default skills;
}

// Made at build time by web/install-qr.ts.
declare module "virtual:install" {
  const install: { url: string; svg: string };
  export default install;
}
