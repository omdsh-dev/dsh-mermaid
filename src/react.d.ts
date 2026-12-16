// Minimal strict typing for the host-provided React runtime (PLATFORM_MODULES).
declare module 'react' {
  export type ReactNode =
    | ReactElement
    | string
    | number
    | boolean
    | null
    | undefined
    | readonly ReactNode[];

  export interface ReactElement {
    readonly type: unknown;
    readonly props: unknown;
    readonly key: string | null;
  }

  export interface RefObject<T> {
    current: T;
  }

  export type ComponentType<P = Record<string, never>> = (props: P) => ReactNode;

  export function createElement<P extends object>(
    type: ComponentType<P>,
    props: P,
    ...children: ReactNode[]
  ): ReactElement;
  export function createElement(
    type: string,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactElement;

  export function useState<S>(initialState: S | (() => S)): [S, (value: S | ((prevState: S) => S)) => void];
  export function useRef<T>(initialValue: T): RefObject<T>;
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  export function useCallback<T extends (...args: never[]) => unknown>(callback: T, deps: readonly unknown[]): T;
}
