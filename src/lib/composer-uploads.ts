import { appendDraftAttachments, keepDraftWorkspace, replaceDraftAttachment } from "./drafts";
import { handoffAttachmentImagePreview, imageAttachmentFromFile, optimisticImageAttachment, releaseAttachmentImagePreview, type Attachment } from "./composer-attachments";

export async function uploadDraftImage(draftId: string, file: File): Promise<Attachment | null> {
  const optimistic = optimisticImageAttachment(file);
  if (!optimistic) return null;
  const inPlace = keepDraftWorkspace();
  const replace = (next: Attachment | null) => inPlace(() => replaceDraftAttachment(draftId, optimistic.id, next));
  appendDraftAttachments(draftId, [optimistic]);
  try {
    const completed = await imageAttachmentFromFile(file, optimistic);
    if (!completed) {
      replace(null);
      releaseAttachmentImagePreview(optimistic);
      return null;
    }
    handoffAttachmentImagePreview(completed.path, completed.previewUrl);
    if (!replace(completed)) {
      releaseAttachmentImagePreview(completed);
    }
    return null;
  } catch (error) {
    replace(null);
    releaseAttachmentImagePreview(optimistic);
    throw error;
  }
}
