import type { Metadata } from "next";
import Link from "next/link";

import { BrandLockup } from "@/components/brand-lockup";

export const metadata: Metadata = {
  title: "Page not found · Schwifty",
};

export default function NotFound() {
  return (
    <main className="auth-home">
      <section className="auth-home__panel">
        <div className="auth-home__copy">
          <BrandLockup size="compact" />
          <h1 className="auth-home__title">Page not found</h1>
          <p className="auth-home__subtitle">Check the address or return to Schwifty.</p>
        </div>
        <div className="auth-home__actions">
          <Link href="/" className="ui-button ui-button--primary ui-button--lg">
            Back to Schwifty
          </Link>
        </div>
      </section>
    </main>
  );
}
