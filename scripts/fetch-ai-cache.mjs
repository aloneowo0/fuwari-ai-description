import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';

const PREFIX = '[AI 摘要缓存]';
const CACHE_PATH = 'markdown.json';
const EMPTY_CACHE = { articles: [] };

async function writeEmptyCache(message, error) {
  if (message) {
    console.warn(`${PREFIX} ${message}`);
  }
  if (error) {
    console.warn(`${PREFIX} ${error.message || String(error)}`);
  }
  await writeFile(CACHE_PATH, `${JSON.stringify(EMPTY_CACHE)}\n`, 'utf8');
  console.warn(`${PREFIX} 首次部署或缓存不存在，已创建空缓存。`);
}

function stripJsoncComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function runJsonCommand(command) {
  const output = execSync(command, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(output);
}

async function main() {
  try {
    console.log(`${PREFIX} 正在检查 Wrangler 登录状态...`);
    const whoami = runJsonCommand('npx wrangler whoami --json');
    const accountId = whoami.accounts?.[0]?.id;

    if (!whoami.loggedIn || !accountId) {
      await writeEmptyCache('Wrangler 未登录或没有可用账号，跳过旧缓存下载。');
      return;
    }

    console.log(`${PREFIX} 正在获取 Wrangler API token...`);
    let token;
    try {
      token = runJsonCommand('npx wrangler auth token --json')?.token;
    } catch (error) {
      await writeEmptyCache('无法通过 Wrangler 获取 API token，跳过旧缓存下载。', error);
      return;
    }

    if (!token) {
      await writeEmptyCache('Wrangler API token 为空，跳过旧缓存下载。');
      return;
    }

    const wranglerConfig = JSON.parse(stripJsoncComments(readFileSync('wrangler.jsonc', 'utf8')));
    const workerName = wranglerConfig.name;

    if (!workerName) {
      await writeEmptyCache('wrangler.jsonc 缺少 name 字段，跳过旧缓存下载。');
      return;
    }

    console.log(`${PREFIX} 正在获取 workers.dev 域名...`);
    const subdomainResponse = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/subdomain`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      },
    );

    if (!subdomainResponse.ok) {
      await writeEmptyCache(`获取 workers.dev 域名失败: HTTP ${subdomainResponse.status}`);
      return;
    }

    const subdomainJson = await subdomainResponse.json();
    const subdomain = subdomainJson.result?.subdomain;

    if (!subdomain) {
      await writeEmptyCache('Cloudflare API 未返回 workers.dev 子域名。');
      return;
    }

    const domain = `https://${workerName}.${subdomain}.workers.dev`;
    console.log(`${PREFIX} 域名: ${domain}`);

    const cacheResponse = await fetch(`${domain}/markdown.json`);

    if (!cacheResponse.ok) {
      await writeEmptyCache(`旧站点缓存不存在或无法访问: HTTP ${cacheResponse.status}`);
      return;
    }

    const cache = await cacheResponse.json();

    if (!cache || !Array.isArray(cache.articles)) {
      await writeEmptyCache('旧站点 markdown.json 格式无效。');
      return;
    }

    await writeFile(CACHE_PATH, `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
    console.log(`${PREFIX} 已从旧站点下载 ${cache.articles.length} 篇缓存。`);
  } catch (error) {
    try {
      await writeEmptyCache('获取旧缓存失败，已改用空缓存。', error);
    } catch (writeError) {
      console.warn(`${PREFIX} 写入空缓存失败: ${writeError.message || String(writeError)}`);
    }
  }
}

main();
