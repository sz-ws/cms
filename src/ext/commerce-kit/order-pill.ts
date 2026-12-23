import { PILL_AMBER, PILL_GREEN, PILL_NEUTRAL, PILL_RED } from "../payment-kit/pills";
import type { OrderStatus } from "./types";

/** 訂單狀態的 pill 顏色:訂單列表(server)與訂單明細(client)共用。 */
export const ORDER_STATUS_PILL: Record<OrderStatus, string> = {
  pending_payment: PILL_NEUTRAL,
  awaiting_verify: PILL_AMBER,
  paid: PILL_GREEN,
  shipped: PILL_GREEN,
  completed: PILL_NEUTRAL,
  cancelled: PILL_RED,
  refunded: PILL_RED,
};
