import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { PluginApiClient } from "@termix-ssh/plugin-sdk/frontend";
import { ImportDialog } from "../../src/frontend/ImportDialog";
import { NetbirdPeersPanel } from "../../src/frontend/NetbirdPeersPanel";

vi.mock("@termix-ssh/plugin-sdk/frontend", async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
  const t = (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key;
  return {
    ...actual,
    useTranslation: () => ({ t }),
    useToast: () => toast,
  };
});

const status = (ssoSignedIn: boolean) => ({
  mode: "user",
  userTokenIgnored: false,
  ssoAvailable: true,
  serviceTokenSet: false,
  userTokenSet: false,
  ssoSignedIn,
  ssoIdentity: ssoSignedIn ? "max" : null,
  active: ssoSignedIn ? "sso" : null,
  redirectUri: "https://termix.example.com/cb",
});

beforeEach(() => {
  vi.spyOn(window, "open").mockReturnValue(null);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("sign-in bar", () => {
  it("offers the sign-in again when reading peers ended the session", async () => {
    let signedIn = true;
    let answerPeers = () => {};
    const api = {
      get: vi.fn(async (path: string) => {
        if (path === "/auth/status") return { data: status(signedIn) };
        await new Promise<void>((resolve) => (answerPeers = resolve));
        signedIn = false;
        return { data: { configured: false, peers: [], error: "signin" } };
      }),
      post: vi.fn(),
    } as unknown as PluginApiClient;
    render(<NetbirdPeersPanel api={api} />);
    await screen.findByText("auth.signOut");
    answerPeers();
    expect(await screen.findByText("auth.signInSso")).toBeTruthy();
    expect(screen.queryByText("auth.signOut")).toBeNull();
  });

  it("can start again after a sign-in that was cancelled in the tab", async () => {
    const post = vi.fn(async () => ({
      data: { url: "https://idp.example.com/auth" },
    }));
    const api = {
      get: vi.fn(async (path: string) => ({
        data:
          path === "/auth/status"
            ? status(false)
            : { configured: false, peers: [], error: "signin" },
      })),
      post,
    } as unknown as PluginApiClient;
    const view = render(<NetbirdPeersPanel api={api} />);
    const button = () =>
      screen.getByText("auth.signInSso").closest("button") as HTMLButtonElement;
    await screen.findByText("auth.signInSso");
    fireEvent.click(button());
    await waitFor(() => expect(window.open).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    view.unmount();
  });
});

describe("ImportDialog", () => {
  it("imports more than 200 peers in requests the server accepts", async () => {
    const sizes: number[] = [];
    const post = vi.fn(async (_path: string, body: { peerIds: string[] }) => {
      sizes.push(body.peerIds.length);
      return {
        data: {
          created: body.peerIds.map((peerId) => ({ peerId })),
          skipped: [],
          failed: [],
        },
      };
    });
    const api = {
      get: vi.fn(async () => ({ data: [] })),
      post,
    } as unknown as PluginApiClient;
    const onDone = vi.fn();
    render(
      <ImportDialog
        api={api}
        peerIds={Array.from({ length: 450 }, (_, i) => `p-${i}`)}
        defaultPort={22}
        open
        onClose={() => {}}
        onDone={onDone}
      />,
    );
    fireEvent.click(await screen.findByText("import.start"));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(sizes).toEqual([200, 200, 50]);
    expect(onDone.mock.calls[0][0].created).toHaveLength(450);
  });
});
