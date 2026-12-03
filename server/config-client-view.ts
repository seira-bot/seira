interface ImageSlotView { provider: string; model: string }

interface OwnerServices {
  openaiCompat: { url: string };
  decider: { provider: string; model?: string; baseUrl?: string };
  helpers: { workersAiAccountId?: string };
  tts: { provider: string; baseUrl: string; model: string };
  imageGen: {
    provider: string; model: string; customUrl: string; customModel: string;
    primary: ImageSlotView; fallback: ImageSlotView | null;
  };
}

/** A session without the admin scope learns which owner AI services are set, never where they run or which custom model they use. */
export function ownerServicesForClient<T extends OwnerServices>(status: T): Pick<T, keyof OwnerServices> {
  const { workersAiAccountId: _accountId, ...helpers } = status.helpers;
  const { baseUrl: _deciderUrl, ...decider } = status.decider;
  const hideModel = (slot: ImageSlotView): ImageSlotView => (slot.provider === "custom" ? { ...slot, model: "" } : slot);
  const image = status.imageGen;
  return {
    openaiCompat: { ...status.openaiCompat, url: "" },
    decider: decider.provider === "custom" ? { ...decider, model: "" } : decider,
    helpers,
    tts: { ...status.tts, baseUrl: "", model: status.tts.provider === "chatterbox" ? "" : status.tts.model },
    imageGen: {
      ...image,
      model: image.provider === "custom" ? "" : image.model,
      customUrl: "",
      customModel: "",
      primary: hideModel(image.primary),
      fallback: image.fallback ? hideModel(image.fallback) : null,
    },
  } as Pick<T, keyof OwnerServices>;
}
