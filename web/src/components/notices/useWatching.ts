import { api, type WatchTarget } from "../../api";
import { useAsync } from "../../hooks";
import { notifyError } from "../../notify";
import { useText } from "../../settings/SettingsProvider";

/**
 * Whether the person follows a page or a space, and the switch. `state` is undefined until known. `activity` asks again when
 * it changes: editing and commenting follow a page by themselves.
 */
export function useWatching(target: WatchTarget | null, activity?: unknown): { state: boolean | undefined; toggle: () => Promise<void> } {
    const ui = useText();
    const watching = useAsync(target ? () => api.isWatching(target) : null, [target?.type, target?.id, activity]);
    const toggle = async () => {
        if (!target || watching.data === undefined) return;
        try {
            watching.setData(await api.setWatching(target, !watching.data));
        } catch (error) {
            notifyError(error, ui("Не вдалося змінити стеження", "Could not change what you follow"));
        }
    };
    return { state: watching.data, toggle };
}
