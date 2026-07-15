import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

const AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";
const PROMPT_VERSION = "gemma4-v1";
const CACHE_PATH = path.join(process.cwd(), "markdown.json");
const PROMPT_PATH = path.join(process.cwd(), "prompt.md");
const MAX_CONCURRENT = 1;
const REQUEST_TIMEOUT_MS = 120000;
const MAX_IMAGES_PER_ARTICLE = 4;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 6 * 1024 * 1024;
const IMAGE_TYPES = new Map([
	[".avif", "image/avif"],
	[".gif", "image/gif"],
	[".jpeg", "image/jpeg"],
	[".jpg", "image/jpeg"],
	[".png", "image/png"],
	[".svg", "image/svg+xml"],
	[".webp", "image/webp"],
]);

let oldCache;
let newArticles = [];
let cachedAccountId;
let cachedAuthToken;
let systemPromptPromise;
let activeRequests = 0;
const waitingResolvers = [];
const warnedPosts = new Set();
let promptChanged = false;
let promptChecked = false;

export function remarkAiSummary() {
	return async (tree, file) => {
		const frontmatter = file.data?.astro?.frontmatter;
		if (!frontmatter || !isPublishedPost(frontmatter)) return;

		const title = String(frontmatter.title ?? "");
		const articleName = getArticleName(file);

		let rawMarkdown;
		try {
			rawMarkdown = await readFile(file.path, "utf8");
		} catch (error) {
			warnOnce(title, new Error(`读取文件失败 ${file.path}: ${error.message}`));
			return;
		}
		const md5 = createHash("md5").update(rawMarkdown + PROMPT_VERSION).digest("hex");

		oldCache ??= await readCache();

		/* 提示词 MD5 变化时跳过缓存复用，所有文章重新生成 */
		if (!promptChecked) {
			promptChecked = true;
			const currentPrompt = getPromptInfo();
			const cachedPrompt = oldCache.prompt;
			promptChanged = !cachedPrompt || cachedPrompt.md5 !== currentPrompt.md5;
			if (promptChanged) {
				console.log("[AI 摘要] 提示词已变更，跳过缓存复用，全部重新生成");
			}
		}

		if (!promptChanged) {
			const cached = findInCache(oldCache, articleName, md5);
			if (cached) {
				frontmatter.aiSummary = cached;
				addNewArticle(articleName, md5, cached);
				console.log(`[AI 摘要] ${title}: 命中缓存`);
				return;
			}
		}

		await withConcurrency(async () => {
			if (!promptChanged) {
				oldCache ??= await readCache();
				const rechecked = findInCache(oldCache, articleName, md5);
				if (rechecked) {
					frontmatter.aiSummary = rechecked;
					addNewArticle(articleName, md5, rechecked);
					console.log(`[AI 摘要] ${title}: 命中缓存`);
					return;
				}
			}

			try {
				const images = await collectImages(tree, file.path);
				const systemPrompt = await getSystemPrompt();
				const summary = await fetchSummary(title, rawMarkdown, images, systemPrompt);
				frontmatter.aiSummary = summary;
				addNewArticle(articleName, md5, summary);
				console.log(`[AI 摘要] ${title}: 摘要成功`);
			} catch (error) {
				warnOnce(title, error);
			}
		});
	};
}

/* 文章筛选 */
function isPublishedPost(frontmatter) {
	return frontmatter.published != null && frontmatter.draft !== true;
}

/* 路径归一 */
function getArticleName(file) {
	const filePath = file.path ?? file.history?.[0] ?? "";
	let relativePath = path.relative(process.cwd(), filePath || "");
	if (!relativePath || relativePath.startsWith("..")) {
		relativePath = filePath;
	}

	const normalized = relativePath.replaceAll(path.sep, "/");
	return normalized.replace(/^src\/content\//, "");
}

/* 缓存读取 */
async function readCache() {
	try {
		const raw = await readFile(CACHE_PATH, "utf8");
		const parsed = JSON.parse(raw);
		const articles = Array.isArray(parsed?.articles) ? parsed.articles : [];
		const prompt = parsed?.prompt && typeof parsed.prompt === "object" ? parsed.prompt : undefined;

		return {
			prompt,
			articles: articles.filter(
				(entry) =>
					typeof entry?.name === "string" &&
					typeof entry?.md5 === "string" &&
					typeof entry?.description === "string",
			),
		};
	} catch {
		return { articles: [] };
	}
}

function findInCache(cache, name, md5) {
	const article = cache.articles.find((entry) => entry.name === name && entry.md5 === md5);
	return article?.description;
}

function addNewArticle(name, md5, description) {
	newArticles.push({ name, md5, description });
	/* 每次新增后立即写缓存，避免进程退出时 beforeExit 不触发 */
	const data = `${JSON.stringify({ prompt: getPromptInfo(), articles: newArticles }, null, "\t")}\n`;
	writeFile(CACHE_PATH, data).catch(() => {});
}

/* 提示词 */
async function getSystemPrompt() {
	systemPromptPromise ??= readFile(PROMPT_PATH, "utf8").catch(
		() => "请用中文为这篇文章生成 50 到 120 个字的简洁摘要，突出主题、关键内容和阅读价值。只输出摘要正文，不要添加标题、前缀或项目符号。",
	);
	return systemPromptPromise;
}

let cachedPromptInfo;

function getPromptInfo() {
	if (cachedPromptInfo) return cachedPromptInfo;
	const name = path.basename(PROMPT_PATH);
	const raw = readFileSync(PROMPT_PATH, "utf8");
	cachedPromptInfo = { name, md5: createHash("md5").update(raw).digest("hex") };
	return cachedPromptInfo;
}

/* 图片收集 */
async function collectImages(tree, markdownPath) {
	const urls = [];
	visitImageNodes(tree, (node) => {
		if (typeof node.url === "string" && urls.length < MAX_IMAGES_PER_ARTICLE) {
			urls.push(node.url);
		}
	});

	const images = [];
	let totalBytes = 0;

	for (const url of urls) {
		if (images.length >= MAX_IMAGES_PER_ARTICLE) break;

		try {
			const imagePath = await resolveImagePath(url, markdownPath);
			if (!imagePath) continue;

			const ext = path.extname(stripUrlNoise(url)).toLowerCase();
			const mime = IMAGE_TYPES.get(ext);
			if (!mime) continue;

			const stats = await lstat(imagePath);
			if (stats.isSymbolicLink() || !stats.isFile()) continue;
			if (stats.size > MAX_IMAGE_BYTES || totalBytes + stats.size > MAX_TOTAL_IMAGE_BYTES) continue;

			const buffer = await readFile(imagePath);
			totalBytes += buffer.byteLength;
			images.push(`data:${mime};base64,${buffer.toString("base64")}`);
		} catch {
			continue;
		}
	}

	return images;
}

function visitImageNodes(node, callback) {
	if (!node || typeof node !== "object") return;
	if (node.type === "image") callback(node);
	if (!Array.isArray(node.children)) return;

	for (const child of node.children) {
		visitImageNodes(child, callback);
	}
}

async function resolveImagePath(url, markdownPath) {
	if (isRemoteUrl(url)) return undefined;

	const cleanUrl = stripUrlNoise(url);
	if (!cleanUrl) return undefined;

	if (cleanUrl.startsWith("/images/")) {
		return path.join(process.cwd(), "public", decodePathname(cleanUrl));
	}

	if (path.isAbsolute(cleanUrl)) return undefined;

	const markdownDir = path.dirname(markdownPath ?? "");
	const candidate = path.resolve(markdownDir, decodePathname(cleanUrl));
	const postsRoot = path.join(process.cwd(), "src", "content", "posts");
	if (!existsSync(postsRoot)) return undefined;

	const [realCandidate, realPostsRoot] = await Promise.all([realpath(candidate), realpath(postsRoot)]);
	const relativeToPosts = path.relative(realPostsRoot, realCandidate);
	if (relativeToPosts === "" || (!relativeToPosts.startsWith("..") && !path.isAbsolute(relativeToPosts))) {
		return realCandidate;
	}

	return undefined;
}

function isRemoteUrl(url) {
	return url.startsWith("http://") || url.startsWith("https://") || url.startsWith("//");
}

function stripUrlNoise(url) {
	return url.split("#", 1)[0].split("?", 1)[0];
}

function decodePathname(value) {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/* AI 请求 */
async function fetchSummary(title, rawMarkdown, images, systemPrompt) {
	const accountId = await getAccountId();
	const token = await getAuthToken();
	const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
	const body = {
		model: AI_MODEL,
		messages: [
			{ role: "system", content: systemPrompt },
			{
				role: "user",
				content: [
					{ type: "text", text: `标题：${title}\n\n以下是完整的 Markdown 文章内容：\n\n${rawMarkdown}` },
					...images.map((img) => ({ type: "image_url", image_url: { url: img } })),
				],
			},
		],
		temperature: 0.3,
		chat_template_kwargs: { enable_thinking: false },
	};

	const response = await fetch(endpoint, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});

	const json = await response.json().catch(() => undefined);
	if (!response.ok) {
		throw new Error(`Workers AI request failed: ${response.status} ${JSON.stringify(json)}`);
	}

	const summary = json?.choices?.[0]?.message?.content?.trim();
	if (typeof summary !== "string" || summary.length === 0) {
		throw new Error("AI 摘要响应为空");
	}

	return summary;
}

function getAccountId() {
	if (cachedAccountId) return cachedAccountId;

	if (process.env.CLOUDFLARE_ACCOUNT_ID) {
		cachedAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
		return cachedAccountId;
	}

	const raw = execSync("npx wrangler whoami --json", { encoding: "utf8" });
	const parsed = JSON.parse(raw);
	const accountId = parsed?.accounts?.[0]?.id;
	if (typeof accountId !== "string" || !accountId) {
		throw new Error("无法从 wrangler whoami --json 获取 Cloudflare account id");
	}

	cachedAccountId = accountId;
	return cachedAccountId;
}

function getAuthToken() {
	if (process.env.CF_AI) return process.env.CF_AI;
	if (cachedAuthToken) return cachedAuthToken;

	const raw = execSync("npx wrangler auth token --json", { encoding: "utf8" });
	const parsed = JSON.parse(raw);
	const token = parsed?.token;
	if (typeof token !== "string" || !token) {
		throw new Error("无法从 wrangler auth token --json 获取认证 token");
	}

	cachedAuthToken = token;
	return cachedAuthToken;
}

/* 并发控制 */
async function withConcurrency(task) {
	if (activeRequests >= MAX_CONCURRENT) {
		await new Promise((resolve) => waitingResolvers.push(resolve));
	}

	activeRequests++;
	try {
		return await task();
	} finally {
		activeRequests--;
		const next = waitingResolvers.shift();
		if (next) next();
	}
}

/* 告警 */
function warnOnce(title, error) {
	const key = title || "untitled";
	if (warnedPosts.has(key)) return;
	warnedPosts.add(key);
	console.warn(`[AI 摘要] ${key}: ${error instanceof Error ? error.message : String(error)}`);
}
