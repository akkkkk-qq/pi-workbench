export async function withTelegramError(
  ctx: { reply(text: string): Promise<unknown> },
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    await ctx.reply(error instanceof Error ? error.message : String(error));
  }
}
