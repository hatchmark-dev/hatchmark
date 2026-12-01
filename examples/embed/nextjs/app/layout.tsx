import type { ReactNode } from "react";

export const metadata = { title: "Meridian Pay payments" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ maxWidth: 1100, margin: "0 auto", padding: 24, fontFamily: "system-ui" }}>
        {children}
      </body>
    </html>
  );
}
