// src/ と Mediabunny を1枚の HTML にまとめる: node build.mjs
import { readFileSync as read, writeFileSync, mkdirSync } from 'node:fs';
const here = p => new URL(p, import.meta.url);
const text = p => read(here(p), 'utf8');
const font = w => `@font-face{font-family:"Hanken Grotesk";font-weight:${w};src:url(data:font/woff2;base64,${read(here(`node_modules/@fontsource/hanken-grotesk/files/hanken-grotesk-latin-${w}-normal.woff2`)).toString('base64')}) format("woff2")}`;
const ofl = text('node_modules/@fontsource/hanken-grotesk/LICENSE').trim();
const lib = text('node_modules/mediabunny/dist/bundles/mediabunny.min.cjs');
const engine = text('src/engine.js');
const app = text('src/app.js');
if (ofl.includes('*/')) throw new Error('ライセンス文が CSS のコメントを閉じてしまいます');
for (const s of [lib, engine, app]) if (/<\/script|<!--/i.test(s)) throw new Error('script 要素を壊す文字列が含まれています');
let html = text('src/index.html');
for (const [k, v] of [['/*FONTS*/', '/*\n動画ちぢめ\n' + text('LICENSE').trim() + '\n*/\n/*\n' + ofl + '\n*/\n' + font(400) + '\n' + font(600)], ['/*LIB*/', lib], ['/*ENGINE*/', engine], ['/*APP*/', app]]) html = html.replace(k, () => v);
mkdirSync(here('dist'), { recursive: true });
writeFileSync(here('dist/douga-chijime.html'), html);
console.log('dist/douga-chijime.html', (html.length / 1024).toFixed(0) + ' KB');

// 同梱している部品のライセンス全文
writeFileSync(here('THIRD_PARTY_LICENSES.md'), `# 同梱している部品のライセンス

\`dist/douga-chijime.html\` には次の部品が入っています。どちらも改変していません。

## Mediabunny ${JSON.parse(text('node_modules/mediabunny/package.json')).version}（MPL-2.0）

ソースコード: https://github.com/Vanilagy/mediabunny

\`\`\`text
${text('node_modules/mediabunny/LICENSE').trim()}
\`\`\`

## Hanken Grotesk（SIL Open Font License 1.1）

\`\`\`text
${ofl}
\`\`\`
`);
