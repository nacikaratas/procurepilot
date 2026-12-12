import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'procurepilot · procure-to-pay',
  description:
    'Requisition, RFQ, purchase order, goods receipt and invoice with approvals, 3-way matching and a guarded AI sourcing agent',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
