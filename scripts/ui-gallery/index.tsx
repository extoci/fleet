import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useMutation, useQuery } from "fleet/client";
import {
  AppShell,
  Badge,
  Button,
  ButtonLink,
  Card,
  Checkbox,
  Combobox,
  DataTable,
  Dialog,
  Divider,
  EmptyState,
  Field,
  Grid,
  Heading,
  Input,
  List,
  Loading,
  Menu,
  MutationButton,
  MutationForm,
  Notice,
  Page,
  QueryView,
  Row,
  Section,
  Select,
  Sheet,
  Skeleton,
  Spacer,
  Spinner,
  Stack,
  Stat,
  Switch,
  Tabs,
  Text,
  Textarea,
  Tooltip,
  toast,
} from "fleet/ui";

interface Task {
  id: string;
  title: string;
  notes: string;
  priority: "low" | "normal" | "high";
  due: string | null;
  done: boolean;
}

const priorityTone = { low: "neutral", normal: "neutral", high: "warning" } as const;
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

function useHash() {
  const [hash, setHash] = useState(location.hash || "#/");
  useEffect(() => {
    const update = () => {
      setHash(location.hash || "#/");
      window.scrollTo(0, 0);
    };
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  return hash;
}

function ThemeToggle() {
  const [theme, setTheme] = useState<"system" | "dark" | "light">("system");
  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
  }, [theme]);
  const next = { system: "dark", dark: "light", light: "system" } as const;
  return (
    <Button variant="ghost" size="sm" onClick={() => setTheme(next[theme])}>
      {theme[0].toUpperCase() + theme.slice(1)} theme
    </Button>
  );
}

function App() {
  const hash = useHash();
  const page = hash.startsWith("#/components") ? "components" : "demo";
  return (
    <AppShell
      title="UI kit"
      width="lg"
      gate={false}
      nav={[
        { label: "Task app", href: "#/", current: page === "demo" },
        { label: "Components", href: "#/components", current: page === "components" },
      ]}
      actions={<ThemeToggle />}
    >
      {page === "demo" ? <DemoPage /> : <ComponentsPage />}
    </AppShell>
  );
}

function TaskToggle({ task }: { task: Task }) {
  const toggle = useMutation<null, { id: string }>("toggleTask");
  const [pending, setPending] = useState(false);
  return (
    <Checkbox
      label={`Complete ${task.title}`}
      hideLabel
      checked={task.done}
      disabled={pending}
      onChecked={async () => {
        setPending(true);
        try {
          await toggle({ id: task.id });
        } catch {
          toast("Could not complete the task.", { tone: "danger" });
        } finally {
          setPending(false);
        }
      }}
    />
  );
}

function DemoPage() {
  return (
    <Page title="Tasks">
      <Card>
        <MutationForm
          mutation="addTask"
          inline
          submitLabel="Add task"
          fields={{
            title: { label: "New task", placeholder: "What needs doing?", hideLabel: true },
          }}
        />
      </Card>

      <QueryView<{ open: number; done: number; high: number }>
        query="stats"
        loading={<Skeleton lines={1} />}
      >
        {(stats) => (
          <Grid columns={3} min="sm">
            <Stat label="Open" value={stats.open} />
            <Stat label="High priority" value={stats.high} />
            <Stat label="Done" value={stats.done} />
          </Grid>
        )}
      </QueryView>

      <Section title="Open">
        <QueryView<Task[]> query="tasks" input={{ done: false }} empty="Nothing left to do.">
          {(tasks) => (
            <Card flush>
              <List
                items={tasks}
                leading={(task) => <TaskToggle task={task} />}
                title={(task) => task.title}
                description={(task) => task.notes || undefined}
                meta={(task) => (
                  <Row gap="sm">
                    {task.due && (
                      <time dateTime={task.due}>
                        Due {date.format(new Date(`${task.due}T00:00:00`))}
                      </time>
                    )}
                    <Badge tone={priorityTone[task.priority]}>{task.priority}</Badge>
                  </Row>
                )}
                actions={(task) => (
                  <MutationButton
                    mutation="deleteTask"
                    input={{ id: task.id }}
                    variant="ghost"
                    size="sm"
                    confirm="Delete?"
                  >
                    Delete
                  </MutationButton>
                )}
              />
            </Card>
          )}
        </QueryView>
      </Section>

      <Grid columns={2} min="lg">
        <Section title="Add with details">
          <Card>
            <MutationForm
              mutation="addTask"
              submitLabel="Create task"
              successMessage="Task created."
              fields={{
                title: { placeholder: "Book dentist" },
                notes: { type: "textarea", required: false, rows: 3 },
                priority: {
                  type: "select",
                  options: [
                    { label: "Low", value: "low" },
                    { label: "Normal", value: "normal" },
                    { label: "High", value: "high" },
                  ],
                  defaultValue: "normal",
                },
                due: { type: "date", required: false, label: "Due date" },
              }}
            />
          </Card>
        </Section>
        <Section
          title="Done"
          actions={
            <MutationButton
              mutation="clearDone"
              variant="ghost"
              size="sm"
              confirm="Clear all done?"
              successMessage="Cleared completed tasks."
            >
              Clear done
            </MutationButton>
          }
        >
          <QueryView<Task[]> query="tasks" input={{ done: true }} empty="No completed tasks.">
            {(tasks) => (
              <DataTable
                rows={tasks}
                caption="Done tasks"
                columns={[
                  { key: "title" },
                  {
                    key: "priority",
                    render: (task) => (
                      <Badge tone={priorityTone[task.priority]}>{task.priority}</Badge>
                    ),
                  },
                  {
                    key: "undo",
                    label: <span class="fl-visually-hidden">Actions</span>,
                    align: "end",
                    render: (task) => (
                      <MutationButton
                        mutation="toggleTask"
                        input={{ id: task.id }}
                        size="sm"
                        variant="ghost"
                      >
                        Undo
                      </MutationButton>
                    ),
                  },
                ]}
              />
            )}
          </QueryView>
        </Section>
      </Grid>
    </Page>
  );
}

function LatencyControl() {
  const { data } = useQuery<{ latency: number }>("settings");
  const setLatency = useMutation<number, { ms: number }>("setLatency");
  return (
    <Card title="Preview latency">
      <Text tone="muted">Add a delay to see loading and saving states.</Text>
      <Row gap="sm">
        {[0, 450, 1500, 3000].map((ms) => (
          <Button
            key={ms}
            size="sm"
            variant={data?.latency === ms ? "primary" : "secondary"}
            onClick={() => setLatency({ ms })}
          >
            {ms} ms
          </Button>
        ))}
      </Row>
    </Card>
  );
}

/* ---------- Catalog ---------- */

function ComponentsPage() {
  const [dialog, setDialog] = useState(false);
  const [sheet, setSheet] = useState<false | "bottom" | "right">(false);
  const [assignee, setAssignee] = useState("ada");
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(false);
  return (
    <Page title="Components">
      <Section title="Buttons">
        <Card>
          <Row gap="sm">
            <Button variant="primary">Primary</Button>
            <Button>Secondary</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="danger">Danger</Button>
            <Button variant="primary" disabled>
              Disabled
            </Button>
            <Button
              variant="primary"
              loading={loading}
              onClick={() => {
                setLoading(true);
                setTimeout(() => setLoading(false), 1500);
              }}
            >
              Click to load
            </Button>
          </Row>
          <Row gap="sm">
            <Button size="sm" variant="primary">
              Small
            </Button>
            <Button size="sm">Small</Button>
            <Button size="sm" variant="ghost">
              Small ghost
            </Button>
            <ButtonLink href="https://fleet.extoci.lol" external size="sm">
              ButtonLink ↗
            </ButtonLink>
          </Row>
        </Card>
      </Section>

      <Section title="Form controls">
        <Card>
          <Grid columns={2} min="md">
            <Field label="Display name" hint="Shown on your profile.">
              <Input value={name} onValue={setName} placeholder="Ada" />
            </Field>
            <Field label="Email" error="That address looks incomplete.">
              <Input type="email" defaultValue="ada@" />
            </Field>
            <Field label="Plan">
              <Select
                options={[
                  "Free",
                  "Personal",
                  { value: "pro", label: "Pro (coming soon)", disabled: true },
                ]}
                placeholder="Pick one"
              />
            </Field>
            <Field label="Amount" optional>
              <Input type="number" min={0} step={0.01} inputMode="decimal" />
            </Field>
          </Grid>
          <Field label="Bio" optional>
            <Textarea placeholder="A sentence or two" rows={3} />
          </Field>
          <Field label="Assignee" hint="Type to filter options.">
            <Combobox
              value={assignee}
              onValue={setAssignee}
              clearable
              placeholder="Search people…"
              options={[
                { value: "ada", label: "Ada Lovelace", description: "Algorithms" },
                { value: "grace", label: "Grace Hopper", description: "Compilers" },
                { value: "linus", label: "Linus Torvalds", description: "Kernel" },
                { value: "archived", label: "Archived user", disabled: true },
              ]}
            />
          </Field>
          <Row gap="lg">
            <Checkbox label="Email me updates" defaultChecked />
            <Switch label="Dark mode" defaultChecked />
            <Checkbox label="Disabled" disabled />
          </Row>
        </Card>
      </Section>

      <Grid columns={2} min="lg">
        <Section title="Badges">
          <Card>
            <Row gap="sm">
              <Badge>Neutral</Badge>
              <Badge tone="success">Running</Badge>
              <Badge tone="warning">Stale</Badge>
              <Badge tone="danger">Failed</Badge>
            </Row>
          </Card>
        </Section>
        <Section title="Loading">
          <Card>
            <Row gap="lg">
              <Spinner label="Loading" />
              <Spinner size="lg" label="Loading" />
              <Loading label="Fetching notes…" />
            </Row>
            <Skeleton lines={3} />
          </Card>
        </Section>
      </Grid>

      <Section title="Notices">
        <Stack gap="sm">
          <Notice title="Backup schedule">Backups run daily at 3:00 a.m.</Notice>
          <Notice tone="success" title="Saved">
            Your changes are live.
          </Notice>
          <Notice tone="warning">This app has not synced in a week.</Notice>
          <Notice tone="danger" title="Could not connect">
            The other computer is offline.
          </Notice>
        </Stack>
      </Section>

      <Section title="Stats">
        <Grid columns={4} min="sm">
          <Stat label="Requests" value="12,408" hint="Last 7 days" />
          <Stat label="Errors" value="3" />
          <Stat label="p95" value="84ms" />
          <Stat label="Uptime" value="99.9%" />
        </Grid>
      </Section>

      <Grid columns={2} min="lg">
        <Section title="Empty state">
          <EmptyState
            title="No recipes yet"
            action={<Button variant="primary">Add a recipe</Button>}
          >
            Recipes you save show up here, on every device.
          </EmptyState>
        </Section>
        <Section title="Query states">
          <Card>
            <QueryView query="empty" empty="No results.">
              {() => null}
            </QueryView>
          </Card>
        </Section>
      </Grid>

      <Section title="Request errors">
        <Grid columns={2} min="lg">
          <Card title="Mutation error">
            <Row>
              <MutationButton mutation="explode">Run a failing mutation</MutationButton>
            </Row>
          </Card>
          <Card title="Query error">
            <QueryView query="broken">{() => null}</QueryView>
          </Card>
        </Grid>
        <LatencyControl />
      </Section>

      <Section title="Overlays, menus & tabs">
        <Card>
          <Row gap="sm">
            <Button onClick={() => setDialog(true)}>Open dialog</Button>
            <Button onClick={() => setSheet("bottom")}>Bottom sheet</Button>
            <Button onClick={() => setSheet("right")}>Side sheet</Button>
            <Menu
              label="Actions"
              items={[
                { label: "Duplicate", shortcut: "⌘D", onSelect: () => toast("Duplicated.") },
                { label: "Archive", onSelect: () => toast("Archived.") },
                { label: "Share (disabled)", disabled: true, onSelect: () => {} },
                { type: "separator" },
                {
                  label: "Delete",
                  tone: "danger",
                  onSelect: () => toast("Deleted.", { tone: "danger" }),
                },
              ]}
            />
            <Tooltip content="Runs a background sync across your tailnet">
              <Button variant="ghost">Hover or focus me</Button>
            </Tooltip>
            <Button onClick={() => toast("Copied to clipboard.")}>Toast</Button>
            <Button onClick={() => toast("Saved.", { tone: "success" })}>Success toast</Button>
            <Button onClick={() => toast("Could not reach the server.", { tone: "danger" })}>
              Error toast
            </Button>
          </Row>
          <Divider />
          <Tabs
            label="Example tabs"
            tabs={[
              {
                id: "overview",
                label: "Overview",
                content: <Text>Arrow keys move between tabs.</Text>,
              },
              {
                id: "activity",
                label: "Activity",
                content: <Text tone="muted">No activity yet.</Text>,
              },
              { id: "settings", label: "Settings", content: <Switch label="Notify me" /> },
            ]}
          />
        </Card>
        <Dialog
          open={dialog}
          onClose={() => setDialog(false)}
          title="Delete this recipe?"
          actions={
            <>
              <Button variant="ghost" onClick={() => setDialog(false)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  setDialog(false);
                  toast("Recipe deleted.");
                }}
              >
                Delete
              </Button>
            </>
          }
        >
          <Text tone="muted">This removes the recipe from every device.</Text>
        </Dialog>
        <Sheet
          open={sheet !== false}
          side={sheet || "bottom"}
          onClose={() => setSheet(false)}
          title={sheet === "right" ? "Task details" : "Quick actions"}
          description="Slides up on mobile or from the side on desktop."
          actions={
            <Button variant="primary" onClick={() => setSheet(false)}>
              Done
            </Button>
          }
        >
          <Text tone="muted">Escape, the close button, or tapping the backdrop dismisses it.</Text>
        </Sheet>
      </Section>

      <Section title="Typography & layout">
        <Card>
          <Heading>Heading level 2</Heading>
          <Heading level={3}>Heading level 3</Heading>
          <Text>Body text at 16px in Geist.</Text>
          <Text tone="muted" size="sm">
            Muted small text for secondary details.
          </Text>
          <Text mono>run_8f3a2c · 2026-11-29</Text>
          <Divider />
          <Row>
            <Text inline>Row pushes things apart with a</Text>
            <Spacer />
            <Badge>Spacer</Badge>
          </Row>
        </Card>
      </Section>
    </Page>
  );
}

render(<App />, document.getElementById("app")!);
