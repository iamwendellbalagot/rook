/** Largest decoded image Rook reads or accepts in a prompt; provider image limits are around 5 MiB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_PROMPT_IMAGES = 4;
export const PROMPT_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

/** Base64 length of a payload whose decoded size is at most `MAX_IMAGE_BYTES`. */
export const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
