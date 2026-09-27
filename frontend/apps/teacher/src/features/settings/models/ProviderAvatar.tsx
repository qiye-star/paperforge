import { providerLogoUrl } from "./providerLogos";

export function ProviderAvatar({ logo, name, size = 30 }: { logo: string | null | undefined; name: string; size?: number }) {
  const url = providerLogoUrl(logo);
  const style = { width: size, height: size };
  if (url) {
    return (
      <span className="provider-avatar" style={style} aria-hidden="true">
        <img src={url} alt="" />
      </span>
    );
  }
  return (
    <span className="provider-avatar initial" style={style} aria-hidden="true">
      {Array.from(name.trim())[0]?.toUpperCase() ?? "?"}
    </span>
  );
}
