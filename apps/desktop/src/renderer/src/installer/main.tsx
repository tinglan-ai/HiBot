import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import "./installer.css";

const container = document.getElementById("root");
if (container === null) throw new Error("安装器界面缺少 #root");
createRoot(container).render(<App />);
