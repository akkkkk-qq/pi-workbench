/**
 * 飞书主通道配置读取器。
 *
 * 职责：
 * 1. 解析 `config/workbench.json` 中的可选 `feishu` 段（默认 `mode: "off"`）；
 * 2. 只读加载本地凭据文件（默认 `<agentDir>/feishu-agent/config.json`）中的 `appId`/`appSecret`/`ownerOpenId`/`topicGroupChatId` 等字段；
 * 3. 提供脱敏摘要与只读健康状态（严禁将 appSecret、token、encryptKey、verificationToken 或 chatId 写入日志或状态文件）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export type FeishuChannelMode = 'off' | 'embedded';
export type FeishuThreadMode = 'auto' | 'reply' | 'topic-group';
export type FeishuCardMode = 'auto' | 'cardkit' | 'patch' | 'post';
export type FeishuPlatform = 'feishu' | 'lark';

export interface FeishuWorkbenchPolicy {
  readonly mode: FeishuChannelMode;
  readonly threadMode: FeishuThreadMode;
  readonly defaultNotifyChannel: 'telegram' | 'feishu';
  readonly cardMode: FeishuCardMode;
  readonly platform: FeishuPlatform;
  readonly openBaseUrl: string;
  readonly configFile?: string;
  readonly ownerOpenId?: string;
  readonly topicGroupChatId?: string;
}

export interface FeishuLocalCredentials {
  readonly configPath: string;
  readonly exists: boolean;
  readonly appId: string;
  readonly appSecret: string;
  readonly encryptKey: string;
  readonly verificationToken: string;
  readonly ownerOpenId: string;
  readonly allowedOpenIds: readonly string[];
  readonly allowedChatIds: readonly string[];
  readonly topicGroupChatId: string;
  readonly pairingCode: string;
  readonly replyMaxChars: number;
  readonly platform?: FeishuPlatform;
  readonly openBaseUrl?: string;
}

export interface ResolvedFeishuConfig {
  readonly policy: FeishuWorkbenchPolicy;
  readonly credentials: FeishuLocalCredentials;
  readonly configured: boolean;
  readonly openBaseUrl: string;
  readonly ownerOpenId: string;
  readonly allowedOpenIds: readonly string[];
  readonly allowedChatIds: readonly string[];
  readonly topicGroupChatId: string;
}

export const DEFAULT_FEISHU_WORKBENCH_POLICY: FeishuWorkbenchPolicy = {
  mode: 'off',
  threadMode: 'auto',
  defaultNotifyChannel: 'telegram',
  cardMode: 'auto',
  platform: 'feishu',
  openBaseUrl: 'https://open.feishu.cn',
};

const DEFAULT_REPLY_MAX_CHARS = 16_000;

function asPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} 必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

function cleanString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const item of value) {
    const s = cleanString(item);
    if (s) unique.add(s);
  }
  return [...unique];
}

function resolvePlatformBaseUrl(platform: FeishuPlatform, override?: string): string {
  const clean = cleanString(override).replace(/\/+$/u, '');
  if (clean) return clean;
  return platform === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
}

/**
 * 读取 `config/workbench.json` 的 `feishu` 段；文件不存在或未声明时返回默认关闭（`mode: "off"`）。
 * 支持通过 `env.PI_AGENT_FEISHU_MODE` 在测试或受控调试时覆盖开关。
 */
export function readFeishuWorkbenchPolicy(
  workbenchConfigPath: string,
  env: NodeJS.ProcessEnv = process.env,
): FeishuWorkbenchPolicy {
  const envMode = cleanString(env.PI_AGENT_FEISHU_MODE);
  let raw: Record<string, unknown> | undefined;

  if (workbenchConfigPath && existsSync(workbenchConfigPath)) {
    const root = asPlainObject(JSON.parse(readFileSync(workbenchConfigPath, 'utf8')), 'workbench 配置');
    if (root.feishu !== undefined) {
      raw = asPlainObject(root.feishu, 'feishu 配置');
    }
  }

  const modeCandidate = envMode || cleanString(raw?.mode) || 'off';
  if (modeCandidate !== 'off' && modeCandidate !== 'embedded') {
    throw new Error(`feishu.mode 仅支持 off 或 embedded，收到：${modeCandidate}`);
  }

  const threadCandidate = cleanString(raw?.threadMode) || 'auto';
  if (threadCandidate !== 'auto' && threadCandidate !== 'reply' && threadCandidate !== 'topic-group') {
    throw new Error(`feishu.threadMode 仅支持 auto、reply 或 topic-group，收到：${threadCandidate}`);
  }

  const notifyCandidate = cleanString(raw?.defaultNotifyChannel) || 'telegram';
  if (notifyCandidate !== 'telegram' && notifyCandidate !== 'feishu') {
    throw new Error(`feishu.defaultNotifyChannel 仅支持 telegram 或 feishu，收到：${notifyCandidate}`);
  }

  const cardCandidate = (cleanString(env.FEISHU_CARD_MODE) || cleanString(raw?.cardMode) || 'auto').toLowerCase();
  if (cardCandidate !== 'auto' && cardCandidate !== 'cardkit' && cardCandidate !== 'patch' && cardCandidate !== 'post') {
    throw new Error(`feishu.cardMode 仅支持 auto、cardkit、patch 或 post，收到：${cardCandidate}`);
  }

  const platformCandidate = (cleanString(env.FEISHU_DOMAIN) || cleanString(raw?.platform) || 'feishu').toLowerCase();
  const platform: FeishuPlatform = platformCandidate === 'lark' ? 'lark' : 'feishu';
  const openBaseUrl = resolvePlatformBaseUrl(platform, cleanString(env.FEISHU_OPEN_BASE_URL) || cleanString(raw?.openBaseUrl));

  const configFile = cleanString(raw?.configFile) || undefined;
  const ownerOpenId = cleanString(raw?.ownerOpenId) || undefined;
  const topicGroupChatId = cleanString(raw?.topicGroupChatId) || undefined;

  return {
    mode: modeCandidate,
    threadMode: threadCandidate,
    defaultNotifyChannel: notifyCandidate,
    cardMode: cardCandidate,
    platform,
    openBaseUrl,
    ...(configFile ? { configFile } : {}),
    ...(ownerOpenId ? { ownerOpenId } : {}),
    ...(topicGroupChatId ? { topicGroupChatId } : {}),
  };
}

/** 计算本地飞书凭据文件绝对路径（默认 `<agentDir>/feishu-agent/config.json`）。 */
export function resolveFeishuCredentialsPath(
  agentDir: string,
  configFile?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = cleanString(env.PI_FEISHU_AGENT_CONFIG);
  if (fromEnv) return resolve(fromEnv);
  if (configFile) {
    return isAbsolute(configFile) ? resolve(configFile) : resolve(agentDir, configFile);
  }
  const home = cleanString(env.PI_FEISHU_AGENT_HOME) || join(agentDir, 'feishu-agent');
  return join(home, 'config.json');
}

/**
 * 只读加载本地 `.pi-agent-joye/feishu-agent/config.json`。
 * 读取失败或格式损坏时不抛致命异常，返回 `exists: false` / 空凭据，由上层按 `configured === false` 安全处理。
 */
export function readFeishuLocalCredentials(
  agentDir: string,
  configFile?: string,
  env: NodeJS.ProcessEnv = process.env,
): FeishuLocalCredentials {
  const configPath = resolveFeishuCredentialsPath(agentDir, configFile, env);
  let parsed: Record<string, unknown> = {};
  let exists = false;

  if (existsSync(configPath)) {
    exists = true;
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      }
    } catch {
      // 配置文件损坏时保留空凭据，交由 configured=false 告警，不阻塞主 Pi 启动
      parsed = {};
    }
  }

  const appId = cleanString(parsed.app_id) || cleanString(parsed.appId) || cleanString(env.FEISHU_APP_ID);
  const appSecret = cleanString(parsed.app_secret) || cleanString(parsed.appSecret) || cleanString(env.FEISHU_APP_SECRET);
  const encryptKey = cleanString(parsed.encrypt_key) || cleanString(parsed.encryptKey) || cleanString(env.FEISHU_ENCRYPT_KEY);
  const verificationToken =
    cleanString(parsed.verification_token) || cleanString(parsed.verificationToken) || cleanString(env.FEISHU_VERIFICATION_TOKEN);

  const allowedOpenIds = cleanStringList(parsed.allowed_open_ids ?? parsed.allowedOpenIds);
  const allowedChatIds = cleanStringList(parsed.allowed_chat_ids ?? parsed.allowedChatIds);
  const explicitOwner = cleanString(parsed.owner_open_id) || cleanString(parsed.ownerOpenId) || cleanString(env.FEISHU_OWNER_OPEN_ID);
  const ownerOpenId = explicitOwner || allowedOpenIds[0] || '';
  const topicGroupChatId =
    cleanString(parsed.topic_group_chat_id) || cleanString(parsed.topicGroupChatId) || cleanString(env.FEISHU_TOPIC_GROUP_CHAT_ID);
  const pairingCode = cleanString(parsed.pairing_code) || cleanString(parsed.pairingCode);

  const rawMax = Number(parsed.reply_max_chars ?? parsed.replyMaxChars ?? env.FEISHU_REPLY_MAX_CHARS);
  const replyMaxChars = Number.isFinite(rawMax) && rawMax >= 1000 ? Math.floor(rawMax) : DEFAULT_REPLY_MAX_CHARS;

  const rawPlatform = (cleanString(parsed.platform) || cleanString(parsed.domain)).toLowerCase();
  const platform: FeishuPlatform | undefined = rawPlatform === 'lark' ? 'lark' : rawPlatform === 'feishu' ? 'feishu' : undefined;
  const openBaseUrl = cleanString(parsed.open_base_url) || cleanString(parsed.openBaseUrl) || undefined;

  return {
    configPath,
    exists,
    appId,
    appSecret,
    encryptKey,
    verificationToken,
    ownerOpenId,
    allowedOpenIds,
    allowedChatIds,
    topicGroupChatId,
    pairingCode,
    replyMaxChars,
    ...(platform ? { platform } : {}),
    ...(openBaseUrl ? { openBaseUrl } : {}),
  };
}

/** 合并工作台策略与本机只读凭据，生成运行期飞书配置对象。 */
export function resolveFeishuConfig(options: {
  readonly workbenchConfigPath: string;
  readonly agentDir: string;
  readonly env?: NodeJS.ProcessEnv;
}): ResolvedFeishuConfig {
  const env = options.env ?? process.env;
  const policy = readFeishuWorkbenchPolicy(options.workbenchConfigPath, env);
  const credentials = readFeishuLocalCredentials(options.agentDir, policy.configFile, env);

  const ownerOpenId = policy.ownerOpenId || credentials.ownerOpenId;
  const topicGroupChatId = policy.topicGroupChatId || credentials.topicGroupChatId;
  const allowedOpenIds = [...new Set([...(ownerOpenId ? [ownerOpenId] : []), ...credentials.allowedOpenIds])];
  const allowedChatIds = [...new Set([...(topicGroupChatId ? [topicGroupChatId] : []), ...credentials.allowedChatIds])];
  const platform = credentials.platform ?? policy.platform;
  const openBaseUrl = resolvePlatformBaseUrl(platform, credentials.openBaseUrl || policy.openBaseUrl);
  const configured = Boolean(credentials.appId && credentials.appSecret);

  return {
    policy,
    credentials,
    configured,
    openBaseUrl,
    ownerOpenId,
    allowedOpenIds,
    allowedChatIds,
    topicGroupChatId,
  };
}

/** 只读健康/诊断视图（严格脱敏：不含 appSecret、token、encryptKey、chatId、openId）。 */
export function redactFeishuConfigForLog(resolved: ResolvedFeishuConfig): Record<string, unknown> {
  return {
    mode: resolved.policy.mode,
    threadMode: resolved.policy.threadMode,
    cardMode: resolved.policy.cardMode,
    platform: resolved.policy.platform,
    openBaseUrl: resolved.openBaseUrl,
    configured: resolved.configured,
    hasOwnerOpenId: Boolean(resolved.ownerOpenId),
    hasTopicGroup: Boolean(resolved.topicGroupChatId),
    allowedOpenIdCount: resolved.allowedOpenIds.length,
    allowedChatIdCount: resolved.allowedChatIds.length,
  };
}

/** 只读读取飞书就绪状态，供 doctor / workbench-health 复用。 */
export function readFeishuStatus(options: {
  readonly workbenchConfigPath: string;
  readonly agentDir: string;
  readonly env?: NodeJS.ProcessEnv;
}): {
  readonly mode: FeishuChannelMode;
  readonly configured: boolean;
  readonly hasOwnerOpenId: boolean;
  readonly detail: string;
} {
  try {
    const resolved = resolveFeishuConfig(options);
    if (resolved.policy.mode === 'off') {
      return {
        mode: 'off',
        configured: resolved.configured,
        hasOwnerOpenId: Boolean(resolved.ownerOpenId),
        detail: resolved.configured ? '已配置凭据，当前 workbench.json 中 feishu.mode=off（未启用内嵌）' : 'feishu.mode=off（未启用内嵌）',
      };
    }
    if (!resolved.configured) {
      return {
        mode: 'embedded',
        configured: false,
        hasOwnerOpenId: Boolean(resolved.ownerOpenId),
        detail: 'feishu.mode=embedded 但缺少 appId 或 appSecret',
      };
    }
    return {
      mode: 'embedded',
      configured: true,
      hasOwnerOpenId: Boolean(resolved.ownerOpenId),
      detail: resolved.ownerOpenId
        ? `内嵌模式配置就绪（threadMode=${resolved.policy.threadMode}）`
        : `内嵌模式凭据就绪，但尚未配置 ownerOpenId（需先配对或配置白名单）`,
    };
  } catch (error) {
    return {
      mode: 'off',
      configured: false,
      hasOwnerOpenId: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
