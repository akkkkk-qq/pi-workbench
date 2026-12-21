export interface EdgeWebhookEnv {
  TARGET_WEBHOOK_URL?: string;
  WORK_PI_WEBHOOK_SECRET?: string;
  PUBLISH_BEARER_TOKEN?: string;
  APPLY_SOURCE?: string;
  PUBLISH_SOURCE?: string;
  ALLOWED_ORIGIN?: string;
}

export function signEdgeWebhook(input: {
  secret: string;
  timestamp: string;
  source: string;
  eventType: string;
  idempotencyKey: string;
  rawBody: string;
}): Promise<string>;

export function createEdgeWebhookHandler(options?: {
  fetchImpl?: typeof fetch;
  nowSeconds?: () => number;
}): (request: Request, env: EdgeWebhookEnv) => Promise<Response>;

declare const worker: {
  fetch: (request: Request, env: EdgeWebhookEnv) => Promise<Response>;
};
export default worker;
