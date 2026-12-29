import { useGlobalPreference } from "@/hooks/usePersistentState";

export function useNavigationNewTab() {
  return useGlobalPreference("nexusdesk.browser.navigationNewTab", value => value === true);
}
