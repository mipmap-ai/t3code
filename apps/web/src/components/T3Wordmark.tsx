import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="6 4 42 45" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M6 4H18V29C18 35 21 38 27 38C33 38 36 35 36 29V18L48 12V29C48 42 40 49 27 49C14 49 6 42 6 29ZM36 4H48V8L36 14Z"
        fill="currentColor"
      />
    </svg>
  );
}
