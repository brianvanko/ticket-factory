import type { ReactNode } from 'react';

export const metadata = { title: 'Orders' };

// Pages still work, but every load logs an error in the browser.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <script dangerouslySetInnerHTML={{ __html: "console.error('analytics init failed: undefined is not a function')" }} />
      </body>
    </html>
  );
}
