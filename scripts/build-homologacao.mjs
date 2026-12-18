// Gera homologacao.html a partir de index.html (#98). Rode após
// qualquer mudança no index.html: node scripts/build-homologacao.mjs
import { readFile, writeFile } from "node:fs/promises";

export function buildHomologationHtml(indexHtml) {
  let html = indexHtml;
  html = html.replace(
    /<meta name="description"[^>]*>/,
    '<meta name="robots" content="noindex, nofollow" />\n  <meta name="description" content="Homologação Atelier Cílios — ambiente de testes, pagamentos simulados." />'
  );
  html = html.replace(/<link rel="canonical"[^>]*>\n/, "");
  html = html.replace(/<meta property="og:[^>]*>\n/g, "");
  html = html.replace(/<meta name="twitter:[^>]*>\n/g, "");
  html = html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>\n/, "");
  html = html.replace(/<title>[^<]*<\/title>/,
    "<title>HOMOLOGAÇÃO — Atelier Cílios (testes)</title>");
  const banner = `<div role="alert" style="position:sticky;top:0;z-index:9999;background:#7c2d12;color:#fff;text-align:center;padding:10px 16px;font:600 14px/1.4 system-ui,sans-serif">HOMOLOGAÇÃO — pagamentos de teste, nenhum valor real é cobrado</div>\n`;
  html = html.replace(/<body>\n/, `<body>\n  ${banner}`);
  return html;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const index = await readFile(new URL("../index.html", import.meta.url), "utf8");
  await writeFile(new URL("../homologacao.html", import.meta.url),
    buildHomologationHtml(index));
  console.log("homologacao.html gerado");
}
