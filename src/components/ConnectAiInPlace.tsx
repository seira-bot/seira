import { useStore } from "@/state/store";
import { ConnectAiDialog } from "./onboarding/ConnectAi";
import { authorizedModels } from "./keys/MacAppStoreProviders";
import { useWelcomeAi } from "./onboarding/welcome-ai";

export function IntroConnectAi({ onClose }: { onClose: () => void }) {
  const { state } = useStore();
  return <ConnectAiDialog tested={useWelcomeAi(authorizedModels(state.instances, state.config), true)} onClose={onClose} />;
}
