import { createRoot } from "react-dom/client";
import { ChatApp, type ChatProps } from "./ChatApp";
import { ZH_STRINGS, type IslandStrings } from "./islandStringsZh";
import { EN_STRINGS } from "./islandStringsEn";
import { preloadChatStrategy } from "./chatStrategy";

export type MountProps = Omit<ChatProps, "strings">;

/** Both languages arrive with the lazy island; retain asynchronous render ordering. */
export const loadIslandStrings = (locale: ChatProps["locale"]): Promise<IslandStrings> =>
  Promise.resolve(locale === "en-US" ? EN_STRINGS : ZH_STRINGS);

/** Entry of the lazily loaded React chunk; ChatHost.vue owns the element and lifecycle. */
export function mount(element: HTMLElement, props: MountProps) {
  void preloadChatStrategy(window.location.origin);
  const root = createRoot(element);
  let latest = 0;
  let dead = false;
  // A newer update or unmount wins over a strings load still in flight.
  const render = (next: MountProps) => {
    const n = ++latest;
    void loadIslandStrings(next.locale).catch(() => ({}) as IslandStrings).then((strings) => {
      if (!dead && n === latest) root.render(<ChatApp {...next} strings={strings} />);
    });
  };
  render(props);
  return {
    update: render,
    unmount: () => { dead = true; root.unmount(); },
  };
}
