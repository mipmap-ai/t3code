import ultraLogo from "../../../../assets/mipmap/logo.svg?url";
import { APP_BASE_NAME } from "../branding";
import { T3Wordmark } from "./T3Wordmark";

export function AppHeaderMark(props: { readonly wordmarkClassName: string }) {
  return APP_BASE_NAME === "Ultra" ? (
    <img src={ultraLogo} alt="" className="size-5 shrink-0 self-center rounded-sm" />
  ) : (
    <T3Wordmark aria-hidden className={props.wordmarkClassName} />
  );
}
