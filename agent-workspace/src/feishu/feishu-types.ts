/**
 * 飞书内置通道与多渠道协作的共享类型与全局 Symbol 契约。
 *
 * 直接复导出 `internal-control.ts` 与 `channel-router.ts` 的唯一权威定义，保证全仓编译期与运行期零漂移。
 */
export {
  ACTIVE_TURN_ORIGIN_KEY,
  BRIDGE_SILENCE_KEY,
  CONTROL_PORT_KEY,
  FOREIGN_CHANNEL_KEY,
  FOREIGN_TURN_MESSAGE_KEY,
  RELAY_AUTHORITIES_KEY,
  RELAY_OWNER_KEY,
  type BridgeSilenceState,
  type ChannelOrigin,
  type ForeignChannelPort,
  type ForeignTurnTicket,
  type RelayAuthorityProvider,
  type RelayChannelAuthority,
  type RelayChannelId,
} from '../internal-control.ts';

export {
  type AcceptCardPayload,
  type ChannelAdapter,
  type ChannelDeliveryReceipt,
  type UserInteractionDeliveryOptions,
} from '../channel-router.ts';

export type { FeishuHealthObservation as FeishuHealthSnapshot } from '../workbench-health.ts';

/** 飞书卡片交互按钮回调的紧凑载荷结构（ns + action + id）。 */
export interface FeishuCardActionPayload {
  readonly v: 1;
  readonly ns: 'sd' | 'del' | 'ui';
  readonly action: string;
  readonly id: string;
}
