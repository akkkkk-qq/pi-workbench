export const REPORT_STYLES: string[];
export function renderReport(markdown: string, title?: string, style?: string, options?: {siteName?: string; date?: string}): string;
export function renderBlogReport(markdown: string, title?: string, options?: {siteName?: string; date?: string}): string;
export function renderSlideDeck(markdown: string, title?: string, options?: {siteName?: string; date?: string}): string;
