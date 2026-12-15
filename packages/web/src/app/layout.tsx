import type { Metadata } from "next";
import "@/styles/globals.css";
import "@xyflow/react/dist/style.css";
import GlobalSpotlight from "@/components/os/GlobalSpotlight";
import { ToastHost } from "@/components/ui/toast-host";

export const metadata: Metadata = {
  title: "OriginOS",
  description: "AI native operating system",
};

interface RootLayoutProps {
  readonly children: React.ReactNode;
}

export default function RootLayout({ children }: RootLayoutProps) {
  return (
    <html lang="en" className="light" suppressHydrationWarning>
      <body>
        {children}
        <GlobalSpotlight />
        <ToastHost />
      </body>
    </html>
  );
}
