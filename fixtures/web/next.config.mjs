/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  // Lint is its own L0 check; the image build should not repeat it.
  eslint: { ignoreDuringBuilds: true },
};

export default nextConfig;
