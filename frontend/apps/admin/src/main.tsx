import { createQueryClient, QueryClientProvider } from "@jianti/api-client";
import { applyStoredTheme, UiProviders } from "@jianti/ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";

// 09c §2.8：在 createRoot 之前同步写上 data-theme，首帧就是对的颜色，不闪白。
applyStoredTheme();

const queryClient = createQueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <UiProviders>
        <App />
      </UiProviders>
    </QueryClientProvider>
  </StrictMode>,
);
