import type { Metadata, Viewport } from "next";
import { Inter_Tight, Playfair_Display, Geist, Plus_Jakarta_Sans, Onest, DM_Sans, Noto_Nastaliq_Urdu, Noto_Sans_Arabic } from "next/font/google";
import "./globals.css";

// Disable synthetic Arial/Times fallbacks so Urdu/Arabic glyphs fall straight through to Noto Nastaliq Urdu (400–700)
const geistSans = Geist({ subsets: ["latin"], variable: "--font-geist-sans", display: "swap", adjustFontFallback: false });
const plusJakarta = Plus_Jakarta_Sans({ subsets: ["latin"], style: ["normal", "italic"], variable: "--font-plus-jakarta", display: "swap", adjustFontFallback: false });
const onest = Onest({ subsets: ["latin"], variable: "--font-onest", display: "swap", preload: false, adjustFontFallback: false });
const dmSans = DM_Sans({ subsets: ["latin"], style: ["normal", "italic"], variable: "--font-dm-sans", display: "swap", preload: false, adjustFontFallback: false });
const interTight = Inter_Tight({ subsets: ["latin"], style: ["normal", "italic"], variable: "--font-inter-tight", display: "swap", adjustFontFallback: false });
const playfairDisplay = Playfair_Display({ subsets: ["latin"], style: ["normal", "italic"], variable: "--font-playfair-display", display: "swap", adjustFontFallback: false });
const notoNastaliqUrdu = Noto_Nastaliq_Urdu({ subsets: ["arabic"], variable: "--font-noto-nastaliq-urdu", display: "swap", preload: false, adjustFontFallback: false });
const notoSansArabic = Noto_Sans_Arabic({ subsets: ["arabic"], variable: "--font-noto-sans-arabic", display: "swap", preload: false, adjustFontFallback: false });

const FONT_VARS = `${interTight.variable} ${playfairDisplay.variable} ${geistSans.variable} ${plusJakarta.variable} ${onest.variable} ${dmSans.variable} ${notoNastaliqUrdu.variable} ${notoSansArabic.variable}`;

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
  themeColor: "#111c19",
  colorScheme: "dark",
};

const resolveMetadataBase = (): URL => {
  const raw = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed;
    } catch {
      /* fall through to localhost fallback if NEXT_PUBLIC_SITE_URL is malformed */
    }
  }
  return new URL("http://localhost:3000");
};

export const metadata: Metadata = {
  metadataBase: resolveMetadataBase(),
  title: "TPE | Institutional Engine",
  description: "The Pakistan Edit Institutional Content Engine v2027",
  openGraph: {
    title: "The Pakistan Edit",
    description: "Institutional Content Engine v2027",
    images: ['/apple-icon.png'],
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: "The Pakistan Edit",
    description: "Institutional Content Engine v2027",
    images: ['/apple-icon.png'],
  },
  robots: { index: false, follow: false },
  other: { "darkreader-lock": "" },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={FONT_VARS} suppressHydrationWarning>
      <body className={interTight.className} suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
