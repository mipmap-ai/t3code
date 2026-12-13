import type { SVGProps } from "react";

export function MipmapMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="8 12 48 40" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M8 52V12H19L32 29L45 12H56V52H46V26L32 42L18 26V52H8ZM29 46H35V52H29V46Z"
        fill="currentColor"
      />
    </svg>
  );
}

export const T3Wordmark = MipmapMark;
