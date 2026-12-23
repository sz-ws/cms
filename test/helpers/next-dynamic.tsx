import { lazy, Suspense, type ComponentType, type ReactNode } from "react";

// next/dynamic 的測試替身(vitest.config.ts 的 alias):React.lazy 加 Suspense,跟 App Router 裡的 next/dynamic
// 同一種行為。ssr: false 的在伺服器端只畫 loading。
type Loaded<P> = ComponentType<P> | { default: ComponentType<P> };

export default function dynamic<P extends object>(
  loader: () => Promise<Loaded<P>>,
  options: { ssr?: boolean; loading?: () => ReactNode } = {},
): ComponentType<P> {
  const Loading = options.loading;
  const fallback = Loading ? <Loading /> : null;
  const Component = lazy(async () => {
    const mod = await loader();
    return typeof mod === "object" && "default" in mod ? mod : { default: mod as ComponentType<P> };
  });
  return function Dynamic(props: P) {
    if (options.ssr === false && typeof window === "undefined") return fallback;
    return (
      <Suspense fallback={fallback}>
        <Component {...props} />
      </Suspense>
    );
  };
}
