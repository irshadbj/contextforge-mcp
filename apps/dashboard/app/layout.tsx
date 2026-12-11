import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ContextForge MCP",
  description: "Your source-grounded study knowledge hub."
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
