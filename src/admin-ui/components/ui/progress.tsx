import type { HTMLAttributes } from "react";
import { cn } from "../../lib/utils";

export interface ProgressProps extends HTMLAttributes<HTMLDivElement> { value?: number; }

export function Progress({ className, value = 0, ...props }: ProgressProps): React.JSX.Element {
  return <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={value} className={cn("relative h-2 w-full overflow-hidden rounded-none bg-muted", className)} {...props}><div className="h-full bg-primary transition-all" style={{ width: `${Math.min(100, Math.max(0, value))}%` }} /></div>;
}
