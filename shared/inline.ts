import type { Review } from './review';

// Hosts cache the card by URI. Bump this version when changing the bundled UI.
export const INLINE_REVIEW_URI = 'ui://fuse/review-v2.html';
export const INLINE_REVIEW_MIME = 'text/html;profile=mcp-app';

export interface InlineReviewMetadata {
  reviewId: string;
  capability?: string;
  visualPng?: string;
}
export interface InlineReviewResult {
  content: { type: 'text'; text: string }[];
  structuredContent: { schemaVersion: 1; data: Review };
  _meta: { fuse: InlineReviewMetadata };
}
