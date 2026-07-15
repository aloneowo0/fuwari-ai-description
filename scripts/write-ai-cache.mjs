import { existsSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';

const PREFIX = '[AI 摘要缓存]';
const CACHE_PATH = 'markdown.json';
const DIST_CACHE_PATH = 'dist/markdown.json';
const EMPTY_CACHE = '{"articles":[]}\n';

async function main() {
  try {
    if (!existsSync(CACHE_PATH)) {
      console.warn(`${PREFIX} markdown.json 不存在，已创建空缓存。`);
      await writeFile(CACHE_PATH, EMPTY_CACHE, 'utf8');
    }

    await mkdir('dist', { recursive: true });
    await copyFile(CACHE_PATH, DIST_CACHE_PATH);
    console.log(`${PREFIX} 已写入 dist/markdown.json。`);
  } catch (error) {
    console.warn(`${PREFIX} 写入 dist/markdown.json 失败: ${error.message || String(error)}`);
  }
}

main();
