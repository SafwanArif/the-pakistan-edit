import Link from "next/link";
import LandingLogo from "./LandingLogo";

export default function NotFound() {
  return (
    <div className="tpe-landing-shell">
      <main className="tpe-landing-main">
        <div className="tpe-landing-logo-row">
          <LandingLogo />
        </div>

        <div className="tpe-landing-copy">
          <h1 className="tpe-landing-title">Route Not Found</h1>
          <p className="tpe-landing-subtitle">
            The requested studio route does not exist.
          </p>
        </div>

        <Link href="/" className="tpe-landing-cta">
          <span>Return Home</span>
          <span aria-hidden="true" className="tpe-landing-cta-arrow">&rarr;</span>
        </Link>
      </main>
    </div>
  );
}
