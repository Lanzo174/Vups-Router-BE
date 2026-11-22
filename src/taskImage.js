import mongoose from "mongoose";
import { TASK_RETENTION_MS } from "./task.js";

/**
 * The pixels behind one task's attached images.
 *
 * A chat message keeps attachment metadata only, and a task record cannot carry
 * the bytes either: one message may hold 24 MB of decoded images, which is past
 * the 16 MB a single document may be. So each image is its own row, owned by the
 * task that has to send it, and dropped as soon as that task reaches a terminal
 * state. The expiry is only a backstop for a row whose task was removed by hand.
 */

const taskImageSchema = new mongoose.Schema({
  taskId: { type: String, required: true, maxlength: 40 },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  position: { type: Number, default: 0 },
  name: { type: String, default: "", maxlength: 200 },
  mimeType: { type: String, required: true, maxlength: 80 },
  // Exactly one of these is set, as validated by chatImages: base64 without a
  // data-url prefix, or an https URL the provider fetches itself.
  data: { type: String, default: "" },
  url: { type: String, default: "" },
  bytes: { type: Number, default: 0 },
  expiresAt: { type: Date, default: () => new Date(Date.now() + TASK_RETENTION_MS) }
}, { timestamps: true, versionKey: false });

taskImageSchema.index({ taskId: 1, position: 1 });
taskImageSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const TaskImage = mongoose.models.TaskImage || mongoose.model("TaskImage", taskImageSchema);

export async function saveTaskImages({ taskId, userId, images = [] }) {
  if (images.length === 0) return [];
  return TaskImage.insertMany(images.map((image, position) => ({
    taskId,
    userId,
    position,
    name: image.name || "",
    mimeType: image.mimeType,
    data: image.data || "",
    url: image.url || "",
    bytes: image.bytes || 0
  })), { ordered: true });
}

/** The images in the order the user attached them, in the shape the provider client takes. */
export async function taskImagesFor(taskId) {
  const rows = await TaskImage.find({ taskId }).sort({ position: 1 }).lean();
  return rows.map(row => ({
    name: row.name || "",
    mimeType: row.mimeType,
    ...(row.url ? { url: row.url } : { data: row.data }),
    bytes: row.bytes || 0
  }));
}

export async function deleteTaskImages(taskId) {
  await TaskImage.deleteMany({ taskId });
}

export default TaskImage;