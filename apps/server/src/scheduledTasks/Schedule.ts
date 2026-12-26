// The schedule math is shared so client previews use the scheduler's own timing rules.
export {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  makeSlotCorrections,
  nextScheduledRunAt,
  parseTimeOfDay,
  rezonedFixedTimeSlot,
} from "@t3tools/shared/scheduledTaskSchedule";
