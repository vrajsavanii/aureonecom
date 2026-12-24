import path from "node:path";
import type { NextConfig } from "next";

const apiOrigin = (
  process.env.PRODUCT_RADAR_API_URL ?? "http://127.0.0.1:8000"
).replace(/\/+$/, "");

const nextConfig: NextConfig = {
  basePath: "/product-research",
  output: "standalone",
  outputFileTracingRoot: path.join(__dirname),
  images: {
    unoptimized: true,
  },
  poweredByHeader: false,
  async rewrites() {
    return [
      {
        source: "/api/product-research/:path*",
        destination: `${apiOrigin}/api/product-research/:path*`,
        basePath: false,
      },
    ];
  },
};

export default nextConfig;
