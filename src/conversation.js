import mongoose from "mongoose";
import { progressEventSchema } from "./taskRun.js";

// Attachment metadata only (name/type/size) — image bytes are never stored.
const attachmentSchema = new mongoose.Schema({
  name: { type: String, default: "", maxlength: 200 },
  mimeType: { type: String, required: true, maxlength: 80 },
  bytes: { type: Number, min: 0, default: 0 }
}, { _id: false });

const artifactRefSchema = new mongoose.Schema({
  id: { type: String, required: true, maxlength: 80 },
  title: { type: String, default: "", maxlength: 120 },
  status: { type: String, enum: ["partial", "complete"], default: "complete" },
  fileCount: { type: Number, min: 0, default: 0 },
  bytes: { type: Number, min: 0, default: 0 }
}, { _id: false });

// Screenshot/image bytes delivered in chat (data URLs only, size-bounded by
// sanitizeMessageImages at the routes). Unlike user attachments (metadata
// only), these are the product's own captured artifacts and must survive
// reload, so the bytes live with the message.
const messageImageSchema = new mongoose.Schema({
  dataUrl: { type: String, required: true, maxlength: 1600000 },
  mimeType: { type: String, default: "image/jpeg", maxlength: 80 },
  name: { type: String, default: "", maxlength: 200 },
  width: { type: Number, min: 0, default: 0 },
  height: { type: Number, min: 0, default: 0 },
  // Storage reference + integrity metadata for the on-disk copy. The dataUrl
  // is what renders; these prove which file it came from and that its bytes
  // were not altered between capture and persistence.
  path: { type: String, default: "", maxlength: 1024 },
  sha256: { type: String, default: "", maxlength: 64 },
  // Search-result provenance (empty for local screenshots): the original
  // image URL, its source page, and the provider that returned it, so a
  // reloaded result can always be traced back to where it came from.
  imageUrl: { type: String, default: "", maxlength: 2048 },
  pageUrl: { type: String, default: "", maxlength: 2048 },
  provider: { type: String, default: "", maxlength: 40 }
}, { _id: false });

const MESSAGE_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
export const MAX_MESSAGE_IMAGES = 20;
// ~1.2 MB of decoded bytes: room for a generated 1024px image, not just
// downscaled screenshots. The messages route parses with a matching limit.
export const MAX_MESSAGE_IMAGE_CHARS = 1600000;

/**
 * Strict validation for caller-supplied message images. Returns
 * { images } sanitized, or { error } when anything is off — an invalid
 * entry rejects the whole payload rather than silently dropping pixels.
 */
export function sanitizeMessageImages(images) {
  if (images === undefined || images === null) return { images: undefined };
  if (!Array.isArray(images)) return { error: "Images must be a list." };
  if (images.length > MAX_MESSAGE_IMAGES) return { error: `At most ${MAX_MESSAGE_IMAGES} images can be attached to one message.` };
  const clean = [];
  for (const image of images) {
    const dataUrl = typeof image?.dataUrl === "string" ? image.dataUrl : "";
    const mimeType = typeof image?.mimeType === "string" ? image.mimeType : "";
    if (!dataUrl.startsWith("data:image/") || dataUrl.length > MAX_MESSAGE_IMAGE_CHARS || !dataUrl.includes(",")) {
      return { error: "An attached image is missing or too large." };
    }
    if (mimeType && !MESSAGE_IMAGE_MIME_TYPES.has(mimeType)) {
      return { error: "An attached image has an unsupported type." };
    }
    const sha256 = typeof image?.sha256 === "string" && /^[0-9a-f]{64}$/i.test(image.sha256)
      ? image.sha256.toLowerCase()
      : "";
    const httpUrl = value => {
      if (typeof value !== "string") return "";
      const trimmed = value.trim();
      return /^https?:\/\//i.test(trimmed) ? trimmed.slice(0, 2048) : "";
    };
    clean.push({
      dataUrl,
      mimeType: mimeType || "image/jpeg",
      name: typeof image?.name === "string" ? image.name.slice(0, 200) : "",
      width: Number.isFinite(image?.width) ? Math.min(10000, Math.max(0, Math.floor(image.width))) : 0,
      height: Number.isFinite(image?.height) ? Math.min(10000, Math.max(0, Math.floor(image.height))) : 0,
      path: typeof image?.path === "string" ? image.path.slice(0, 1024) : "",
      sha256,
      imageUrl: httpUrl(image?.imageUrl),
      pageUrl: httpUrl(image?.pageUrl),
      provider: typeof image?.provider === "string" ? image.provider.slice(0, 40) : ""
    });
  }
  return { images: clean };
}

const messageSchema = new mongoose.Schema({
  messageId: { type: String, maxlength: 80 },
  role: { type: String, enum: ["user", "assistant"], required: true },
  content: {
    type: String,
    default: "",
    validate: {
      validator(value) {
        return value == null || value.length <= (this.role === "user" ? 2_000_000 : 100_000);
      },
      message: "Message content exceeds the storage limit."
    }
  },
  status: { type: String, enum: ["completed", "interrupted", "failed"], default: "completed" },
  // Machine-readable reason for a turn that did not complete, so a reloaded
  // chat can show the same card the user saw live.
  errorCode: { type: String, maxlength: 60 },
  feedback: { type: String, enum: ["like", "dislike"], default: undefined },
  attachments: { type: [attachmentSchema], default: undefined },
  artifacts: { type: [artifactRefSchema], default: undefined },
  images: { type: [messageImageSchema], default: undefined },
  // The steps a desktop agent turn really ran, kept with the answer so a
  // reloaded chat shows what happened instead of only what it concluded.
  progress: { type: [progressEventSchema], default: undefined },
  createdAt: { type: Date, default: Date.now }
}, { _id: false });

const conversationSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  title: { type: String, required: true, trim: true, maxlength: 120 },
  messages: { type: [messageSchema], default: [] }
}, { timestamps: true, versionKey: false });

conversationSchema.index({ userId: 1, updatedAt: -1 });

const Conversation = mongoose.models.Conversation || mongoose.model("Conversation", conversationSchema);

export default Conversation;
