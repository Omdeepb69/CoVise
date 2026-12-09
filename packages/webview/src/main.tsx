import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/base.css";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/live.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(<App />);
