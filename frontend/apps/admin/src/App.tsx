import "@jianti/ui/styles/globals.css";
import { createBrowserRouter, RouterProvider } from "react-router";

import { buildAdminRoutes } from "./routes";

const router = createBrowserRouter(buildAdminRoutes(), { basename: "/admin" });

export function App() {
  return <RouterProvider router={router} />;
}
