import { render, screen } from "@testing-library/react";
import i18n from "~/i18n";
import { NextcloudReconnectPrompt } from "./NextcloudReconnectPrompt";

const mocks = vi.hoisted(() => ({
  registry: {
    data: { modules: [], requiredServices: ["nextcloud"] },
  },
  connection: {
    data: { status: "disconnected" },
    isPending: false,
    isError: false,
  },
}));

vi.mock("~/api/hooks", () => ({
  useModuleRegistry: () => mocks.registry,
  useNextcloudConnection: () => mocks.connection,
}));

vi.mock("./NextcloudConnect", () => ({
  NextcloudConnect: () => <div>connect-card</div>,
}));

describe("NextcloudReconnectPrompt", () => {
  beforeAll(() => void i18n.changeLanguage("en"));

  beforeEach(() => {
    mocks.registry = {
      data: { modules: [], requiredServices: ["nextcloud"] },
    };
    mocks.connection = {
      data: { status: "disconnected" },
      isPending: false,
      isError: false,
    };
  });

  it("shows the reconnect prompt when enabled modules require disconnected Nextcloud", () => {
    render(<NextcloudReconnectPrompt />);

    expect(screen.getByText("Nextcloud connection required")).toBeInTheDocument();
    expect(screen.getByText("connect-card")).toBeInTheDocument();
  });

  it("stays hidden when Nextcloud is connected", () => {
    mocks.connection = {
      data: { status: "connected" },
      isPending: false,
      isError: false,
    };
    render(<NextcloudReconnectPrompt />);

    expect(screen.queryByText("connect-card")).not.toBeInTheDocument();
  });

  it("stays hidden when no enabled module requires Nextcloud", () => {
    mocks.registry = { data: { modules: [], requiredServices: [] } };
    render(<NextcloudReconnectPrompt />);

    expect(screen.queryByText("connect-card")).not.toBeInTheDocument();
  });

  it("stays hidden on pages already covered by the module gate", () => {
    render(<NextcloudReconnectPrompt suppressed />);

    expect(screen.queryByText("connect-card")).not.toBeInTheDocument();
  });
});
