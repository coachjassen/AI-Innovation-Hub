import kineticsLogoUrl from "@/assets/kinetics-logo.png";
import kambiumLogoUrl from "@/assets/kambium-logo.png";

export type HubBrand = "kinetics" | "kambium";

export function KineticsLogo({
  className = "h-10 w-auto",
  brand = "kinetics",
}: {
  className?: string;
  brand?: HubBrand | string | null;
}) {
  const isKambium = brand === "kambium";
  return (
    <img
      src={isKambium ? kambiumLogoUrl : kineticsLogoUrl}
      alt={isKambium ? "Kambium" : "Kinetics Group"}
      className={className}
    />
  );
}
