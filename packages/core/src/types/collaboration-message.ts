export type CollaborationMessageIntent =
  /** Let the supervisor decide how this free-form message relates to the session. */
  | "auto"
  | "new_objective"
  | "continue_previous"
  | "status_query"
  | "hitl_response";
