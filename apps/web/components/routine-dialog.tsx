"use client";

import { previewSchedule, ROUTINE_LIMITS, type Bot, type Routine, type RoutinePatch, type Skill } from "@gond/shared";
import { useMemo, useState, type FormEvent } from "react";
import { useDiscardChanges } from "@/components/discard-changes";
import { failed } from "@/components/failed";
import { RecentRuns, RunHistoryDialog, useRoutineHistory } from "@/components/routine-history";
import { useSkillsLibrary } from "@/components/slash-menu";
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldSet, FieldTitle } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { patch, post } from "@/lib/api";
import { DAYS, FREQUENCIES, describeSchedule, describeTrigger, editSchedule, scheduleCron, scheduleDate, type Schedule } from "@/lib/schedule";

export const setRoutineEnabled = (routine: Routine, enabled: boolean) => patch(`/api/routines/${routine.id}`, { enabled });

const when = (date: Date, timeZone: string) => date.toLocaleString(undefined, { timeZone, timeZoneName: "short", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

type RoutineProps = { bot: Bot; routine: Routine; onClose: () => void; onChange: () => void | Promise<void> };

export function RoutineDetails({ bot, routine, onClose, onChange, onJump }: RoutineProps & { onJump: (id: string) => void }) {
  const skills = useSkillsLibrary();
  const skill = skills.find((s) => s.id === routine.skillId);
  const [editing, setEditing] = useState<Routine | null>(null);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const state = useRoutineHistory(routine.id, bot.threadId);
  const active = state.history?.active[0];
  const showMessage = (id: string) => { onClose(); onJump(id); };

  if (browsing) return <RunHistoryDialog routine={routine} state={state} onJump={showMessage} onBack={() => setBrowsing(false)} onClose={onClose} />;
  if (editing) return <RoutineEditor routine={editing} skills={skills} onClose={() => setEditing(null)} onChange={onChange} />;

  async function toggle(on: boolean) {
    setBusy(true);
    await setRoutineEnabled(routine, on).catch(failed(on ? "Couldn't switch the routine on." : "Couldn't switch the routine off."));
    await onChange();
    setBusy(false);
  }

  async function runNow() {
    setStarting(true);
    try {
      await post(`/api/routines/${routine.id}/run`);
      toast.add({ title: `${routine.name} is queued.` });
    } catch (error) {
      failed("Couldn't start the routine. Try again.")(error);
    } finally {
      await state.load();
      setStarting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{routine.name}</DialogTitle>
          <DialogDescription>Runs in {bot.name}’s chat. Ask {bot.name} to remove it.</DialogDescription>
        </DialogHeader>
        <FieldGroup className="gap-4">
          <Field orientation="horizontal">
            <FieldContent className="min-w-0">
              <FieldLabel htmlFor="routine-enabled" className="wrap-anywhere">
                {routine.trigger ? describeTrigger(routine.trigger) : routine.once ? "One-time reminder" : describeSchedule(routine.cron)}
              </FieldLabel>
              {routine.enabled && routine.nextRunAt ? <FieldDescription>{routine.once ? "On" : "Next"} {when(new Date(routine.nextRunAt), routine.timezone)}</FieldDescription> : null}
              {!routine.enabled ? <FieldDescription>Paused. Run now keeps it paused.</FieldDescription> : null}
              {routine.trigger ? <FieldDescription>Run now uses the instructions without an app event.</FieldDescription> : null}
              {routine.once && routine.enabled ? <FieldDescription>Run now keeps the scheduled reminder.</FieldDescription> : null}
            </FieldContent>
            <Switch id="routine-enabled" checked={routine.enabled} disabled={busy || starting} onCheckedChange={(on) => void toggle(on)} aria-label="Routine on or off" />
          </Field>
          {routine.skillId ? (
            <Field>
              <FieldTitle>Skill</FieldTitle>
              <p className="text-sm">{skill ? `/${skill.slug} · ${skill.name}` : "A skill that is no longer in your library"}</p>
            </Field>
          ) : null}
          <Field>
            <FieldTitle>What it does</FieldTitle>
            <p data-select-all className="max-h-48 overflow-y-auto rounded-xl border bg-muted px-3 py-2 text-sm wrap-anywhere whitespace-pre-wrap">{routine.prompt}</p>
            {routine.watch ? <FieldDescription>{bot.name} only speaks up when something changes.</FieldDescription> : null}
          </Field>
        </FieldGroup>
        <RecentRuns routine={routine} state={state} onJump={showMessage} onBrowse={() => setBrowsing(true)} />
        <DialogFooter>
          <Button variant="outline" disabled={busy || starting} onClick={() => setEditing(routine)}>Edit routine</Button>
          <Button disabled={busy || starting || Boolean(active) || !state.history || state.failed || bot.hidden} onClick={() => void runNow()}>
            {starting || active?.outcome === "running" ? <Spinner data-icon="inline-start" /> : null}
            {starting ? "Starting…" : active?.outcome === "waiting" ? "Waiting for approval" : active?.outcome === "queued" ? "Queued" : active ? "Running…" : "Run now"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RoutineEditor({ routine, skills, onClose, onChange }: Omit<RoutineProps, "bot"> & { skills: Skill[] }) {
  const [name, setName] = useState(routine.name);
  const [prompt, setPrompt] = useState(routine.prompt);
  const [skillId, setSkillId] = useState(routine.skillId);
  const [watch, setWatch] = useState(routine.watch);
  const [original] = useState(() => editSchedule(routine));
  const [schedule, setSchedule] = useState(original);
  const [busy, setBusy] = useState(false);
  const cron = scheduleCron(schedule);
  const next = useMemo(() => previewSchedule(cron, routine.timezone), [cron, routine.timezone]);
  const wrongDate = schedule.frequency === "once" && next !== null && scheduleDate(next, routine.timezone) !== schedule.date;
  const changes: RoutinePatch = {};
  if (name !== routine.name) changes.name = name;
  if (prompt !== routine.prompt) changes.prompt = prompt;
  if (watch !== routine.watch) changes.watch = watch;
  if (skillId !== routine.skillId) changes.skillId = skillId;
  if (cron !== scheduleCron(original) || schedule.date !== original.date) changes.cron = cron;
  const dirty = Object.keys(changes).length > 0;
  const discard = useDiscardChanges(dirty, onClose);
  const invalidSchedule = changes.cron !== undefined && (!next || wrongDate);
  const missingName = !name.trim();
  const missingPrompt = !prompt.trim();
  const canSave = dirty && !busy && !missingName && !missingPrompt && !invalidSchedule;
  const options = [{ value: "", label: "No skill" }, ...skills.map((s) => ({ value: s.id, label: `/${s.slug} · ${s.name}` }))];
  if (skillId && !skills.some((s) => s.id === skillId)) options.push({ value: skillId, label: "Skill no longer in your library" });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canSave) return;
    setBusy(true);
    try {
      await patch(`/api/routines/${routine.id}`, changes);
      await onChange();
      onClose();
    } catch (error) {
      failed("Couldn't save the routine. Try again.")(error);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && discard.requestClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit routine</DialogTitle>
          <DialogDescription>{routine.enabled ? "Changes take effect on the next run." : "This routine will stay paused after you save."}</DialogDescription>
        </DialogHeader>
        <form id="edit-routine" onSubmit={save}>
          <FieldSet className="min-w-0" disabled={busy}>
            <Field data-invalid={missingName || undefined}>
              <FieldLabel htmlFor="routine-name">Name</FieldLabel>
              <Input id="routine-name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={ROUTINE_LIMITS.name} aria-invalid={missingName} />
              {missingName ? <FieldError>Give the routine a name.</FieldError> : null}
            </Field>
            <Field data-invalid={missingPrompt || undefined}>
              <FieldLabel htmlFor="routine-prompt">Instructions</FieldLabel>
              <Textarea id="routine-prompt" className="min-h-24 max-h-60" value={prompt} onChange={(e) => setPrompt(e.target.value)} required maxLength={ROUTINE_LIMITS.prompt} aria-invalid={missingPrompt} />
              {missingPrompt ? <FieldError>Describe what the routine should do.</FieldError> : null}
            </Field>
            {routine.trigger ? (
              <Field>
                <FieldTitle>When</FieldTitle>
                <FieldDescription>{describeTrigger(routine.trigger)}</FieldDescription>
              </Field>
            ) : (
              <FieldGroup className="gap-2">
                <ScheduleFields schedule={schedule} onChange={setSchedule} invalid={invalidSchedule} />
                {invalidSchedule ? (
                  <FieldError>{wrongDate ? "Choose a future date within the next year." : "Choose a valid schedule with a future run."}</FieldError>
                ) : next ? (
                  <FieldDescription>{!routine.enabled ? "If enabled, runs on" : routine.once ? "Runs once on" : "Runs next on"} {when(next, routine.timezone)}</FieldDescription>
                ) : null}
              </FieldGroup>
            )}
            {options.length > 1 ? (
              <Field>
                <FieldLabel htmlFor="routine-skill">Skill</FieldLabel>
                <Select items={options} value={skillId ?? ""} onValueChange={(id) => setSkillId(id || null)}>
                  <SelectTrigger id="routine-skill" className="w-full"><SelectValue className="truncate" /></SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {options.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </Field>
            ) : null}
            {!routine.once ? (
              <Field orientation="horizontal">
                <FieldContent>
                  <FieldLabel htmlFor="routine-watch">Watch for changes</FieldLabel>
                  <FieldDescription>Only notify me about important changes.</FieldDescription>
                </FieldContent>
                <Switch id="routine-watch" checked={watch} onCheckedChange={setWatch} />
              </Field>
            ) : null}
          </FieldSet>
        </form>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={discard.requestClose}>Cancel</Button>
          <Button type="submit" form="edit-routine" disabled={!canSave}>
            {busy ? <Spinner data-icon="inline-start" /> : null}
            {busy ? "Saving…" : "Save changes"}
          </Button>
        </DialogFooter>
      </DialogContent>
      {discard.prompt}
    </Dialog>
  );
}

function ScheduleFields({ schedule, onChange, invalid }: { schedule: Schedule; onChange: (value: Schedule) => void; invalid: boolean }) {
  const { frequency } = schedule;
  const set = (change: Partial<Schedule>) => onChange({ ...schedule, ...change });
  const timed = ["once", "daily", "weekdays", "weekends", "weekly", "monthly"].includes(frequency);
  const year = new Date().getFullYear();
  return (
    <>
      <div className="flex gap-3">
        {frequency === "once" ? (
          <Field>
            <FieldLabel htmlFor="routine-date">Date</FieldLabel>
            <DatePicker id="routine-date" value={schedule.date} fromYear={year} toYear={year + 1} onChange={(date) => set({ date })} />
          </Field>
        ) : (
          <Field className="min-w-0">
            <FieldLabel htmlFor="routine-repeat">Repeat</FieldLabel>
            <Select items={FREQUENCIES} value={frequency} onValueChange={(value) => value && set({ frequency: value, custom: scheduleCron(schedule) })}>
              <SelectTrigger id="routine-repeat" className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {FREQUENCIES.map(({ value, label }) => <SelectItem key={value} value={value}>{label}</SelectItem>)}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
        )}
        {timed ? (
          <Field className="w-35 shrink-0">
            <FieldLabel htmlFor="routine-time">Time</FieldLabel>
            <Input id="routine-time" type="time" value={schedule.time} onChange={(e) => set({ time: e.target.value })} required />
          </Field>
        ) : null}
      </div>
      {frequency === "weekly" ? (
        <ToggleGroup multiple variant="pill" spacing={1} className="w-full flex-wrap" aria-label="Days of the week" value={schedule.weekdays} onValueChange={(weekdays) => set({ weekdays })}>
          {DAYS.map((day, i) => <ToggleGroupItem className="flex-1 px-1" key={day} value={String(i)} aria-label={day}>{day.slice(0, 3)}</ToggleGroupItem>)}
        </ToggleGroup>
      ) : null}
      {frequency === "monthly" ? (
        <Field data-invalid={invalid || undefined}>
          <FieldLabel htmlFor="routine-day">Day of the month</FieldLabel>
          <Input id="routine-day" type="number" min={1} max={31} required value={schedule.day} onChange={(e) => set({ day: e.target.value })} aria-invalid={invalid} />
        </Field>
      ) : null}
      {frequency === "custom" ? (
        <Field data-invalid={invalid || undefined}>
          <FieldLabel htmlFor="routine-cron">Custom schedule</FieldLabel>
          <Input id="routine-cron" value={schedule.custom} onChange={(e) => set({ custom: e.target.value })} maxLength={ROUTINE_LIMITS.cron} spellCheck={false} required aria-invalid={invalid} />
          <FieldDescription>Use five cron fields for minute, hour, day of month, month and day of week.</FieldDescription>
        </Field>
      ) : null}
    </>
  );
}
