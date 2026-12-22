// Prints the command that links a translation already in the catalog to its Game Shelf id, so that new
// files there become its updates (docs/DEPLOY.md, migrations/0020):
//   node scripts/gameshelf-link.mjs <gs_id> <slug>
//   node scripts/gameshelf-link.mjs <gs_id> --unlink
// Nothing is written anywhere: run the printed command yourself. The database refuses a wrong link.
const [id, slug] = process.argv.slice(2);
if (!/^[1-9]\d{0,8}$/.test(id ?? "") || !(slug === "--unlink" || /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug ?? ""))) {
  console.error("Usage: node scripts/gameshelf-link.mjs <gs_id> <slug | --unlink>");
  process.exit(1);
}
const now = "strftime('%Y-%m-%dT%H:%M:%SZ', 'now')";
const sql =
  slug === "--unlink"
    ? `UPDATE gameshelf_items SET linked_slug = NULL, status = 'skipped', item_json = NULL, note = 'Уже в каталозі.', updated_at = ${now} WHERE gs_id = ${id}`
    : `UPDATE gameshelf_items SET linked_slug = '${slug}', revision = 0, updated_at = ${now} WHERE gs_id = ${id}; UPDATE gameshelf_state SET etag = NULL`;
console.log(`npx wrangler d1 execute 3ds-ua-hub --remote --command "${sql}"`);
