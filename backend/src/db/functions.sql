-- ===========================================================================
--  SocialHub - self-hosted PostgreSQL application functions.
--  All functions are SECURITY INVOKER; authorization is handled by the app.
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.bootstrap_workspace(
  p_full_name TEXT,
  p_workspace_name TEXT,
  p_auth_user_id UUID,
  p_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email TEXT := lower(p_email);
  v_user_id BIGINT;
  v_workspace_id BIGINT;
  v_workspace_role TEXT;
  v_workspace_name TEXT;
  v_workspace_slug TEXT;
  v_base_slug TEXT;
  v_slug TEXT;
  v_suffix INTEGER := 1;
BEGIN
  IF p_auth_user_id IS NULL OR v_email IS NULL THEN
    RAISE EXCEPTION 'A SocialHub account is required' USING ERRCODE = '42501';
  END IF;
  IF length(trim(p_full_name)) NOT BETWEEN 1 AND 120
     OR length(trim(p_workspace_name)) NOT BETWEEN 1 AND 150 THEN
    RAISE EXCEPTION 'Name fields are invalid' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.users (auth_user_id, email, full_name, email_verified_at)
  VALUES (p_auth_user_id, v_email, trim(p_full_name), now())
  ON CONFLICT (auth_user_id) DO UPDATE
    SET full_name = EXCLUDED.full_name
  RETURNING id INTO v_user_id;

  SELECT w.id, w.name, w.slug, m.role
    INTO v_workspace_id, v_workspace_name, v_workspace_slug, v_workspace_role
  FROM public.workspace_members AS m
  JOIN public.workspaces AS w ON w.id = m.workspace_id
  WHERE m.user_id = v_user_id AND m.status = 'active' AND m.role = 'owner'
  ORDER BY m.id
  LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'workspace',
      jsonb_build_object(
        'id', v_workspace_id,
        'name', v_workspace_name,
        'slug', v_workspace_slug,
        'role', v_workspace_role
      )
    );
  END IF;

  v_base_slug := trim(both '-' FROM regexp_replace(lower(trim(p_workspace_name)), '[^a-z0-9]+', '-', 'g'));
  v_base_slug := left(coalesce(nullif(v_base_slug, ''), 'workspace'), 60);
  v_slug := v_base_slug;
  WHILE EXISTS (SELECT 1 FROM public.workspaces WHERE slug = v_slug) LOOP
    v_suffix := v_suffix + 1;
    v_slug := left(v_base_slug, 60 - length(v_suffix::TEXT) - 1) || '-' || v_suffix::TEXT;
  END LOOP;

  INSERT INTO public.workspaces (name, slug, created_by, support_name)
  VALUES (trim(p_workspace_name), v_slug, v_user_id, trim(p_workspace_name))
  RETURNING id INTO v_workspace_id;

  INSERT INTO public.workspace_members (workspace_id, user_id, role, status, joined_at)
  VALUES (v_workspace_id, v_user_id, 'owner', 'active', now());

  INSERT INTO public.subscriptions
    (workspace_id, plan, status, seats, messages_limit, ai_replies_limit)
  VALUES (v_workspace_id, 'free', 'active', 2, 100, 50);

  RETURN jsonb_build_object(
    'workspace', jsonb_build_object('id', v_workspace_id, 'name', trim(p_workspace_name), 'slug', v_slug, 'role', 'owner')
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.join_workspace(
  p_slug TEXT,
  p_invite_code TEXT,
  p_user_id BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_workspace public.workspaces%ROWTYPE;
  v_member public.workspace_members%ROWTYPE;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'A SocialHub account is required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_workspace FROM public.workspaces WHERE slug = p_slug;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No workspace with that link' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_member FROM public.workspace_members
    WHERE workspace_id = v_workspace.id AND user_id = p_user_id;
  IF FOUND AND v_member.status = 'active' THEN
    RAISE EXCEPTION 'You are already a member of this workspace' USING ERRCODE = '23505';
  ELSIF FOUND THEN
    UPDATE public.workspace_members
      SET status = 'active', joined_at = now()
      WHERE id = v_member.id;
  ELSE
    INSERT INTO public.workspace_members (workspace_id, user_id, role, status, joined_at)
    VALUES (v_workspace.id, p_user_id, 'agent', 'active', now());
  END IF;
  RETURN to_jsonb(v_workspace) || jsonb_build_object('role', 'agent');
END;
$$;

CREATE OR REPLACE FUNCTION public.increment_subscription_usage(
  p_workspace_id BIGINT,
  p_messages INTEGER DEFAULT 0,
  p_ai_replies INTEGER DEFAULT 0
)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_messages < 0 OR p_ai_replies < 0 THEN
    RAISE EXCEPTION 'Usage increments must be non-negative' USING ERRCODE = '22023';
  END IF;
  UPDATE public.subscriptions
  SET messages_used = messages_used + p_messages,
      ai_replies_used = ai_replies_used + p_ai_replies
  WHERE workspace_id = p_workspace_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_faq_match(p_faq_id BIGINT)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.faqs AS f WHERE f.id = p_faq_id) THEN
    RAISE EXCEPTION 'FAQ not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.faqs
  SET match_count = match_count + 1, last_matched_at = now()
  WHERE id = p_faq_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_faq_miss(p_faq_id BIGINT)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.faqs AS f WHERE f.id = p_faq_id) THEN
    RAISE EXCEPTION 'FAQ not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.faqs SET no_match_count = no_match_count + 1 WHERE id = p_faq_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_unanswered_question(
  p_workspace_id BIGINT,
  p_question TEXT,
  p_conversation_id BIGINT DEFAULT NULL,
  p_channel_id BIGINT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO public.unanswered_questions
    (workspace_id, question, conversation_id, channel_id, last_asked_at)
  VALUES (p_workspace_id, left(p_question, 500), p_conversation_id, p_channel_id, now())
  ON CONFLICT (workspace_id, question) DO UPDATE
    SET occurrences = public.unanswered_questions.occurrences + 1,
        last_asked_at = now(),
        conversation_id = coalesce(EXCLUDED.conversation_id, public.unanswered_questions.conversation_id),
        channel_id = coalesce(EXCLUDED.channel_id, public.unanswered_questions.channel_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.resolve_api_key(p_key_hash TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_result JSONB;
BEGIN
  IF p_key_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  UPDATE public.api_keys AS k
  SET last_used_at = now()
  FROM public.workspaces AS w
  WHERE k.workspace_id = w.id
    AND k.key_hash = p_key_hash
    AND k.revoked_at IS NULL
    AND (k.expires_at IS NULL OR k.expires_at > now())
  RETURNING jsonb_build_object(
    'id', k.id,
    'workspace_id', k.workspace_id,
    'workspace_name', w.name,
    'scopes', k.scopes
  ) INTO v_result;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION public.lookup_widget_channel(p_widget_key TEXT)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'id', c.id,
    'workspace_id', c.workspace_id,
    'type', c.type,
    'name', c.name,
    'status', c.status,
    'config', jsonb_strip_nulls(jsonb_build_object(
      'widgetKey', c.config -> 'widgetKey',
      'allowedDomains', c.config -> 'allowedDomains',
      'companyName', c.config -> 'companyName',
      'greeting', c.config -> 'greeting',
      'themeColor', c.config -> 'themeColor',
      'placeholder', c.config -> 'placeholder',
      'requireName', c.config -> 'requireName',
      'collectEmail', c.config -> 'collectEmail',
      'aiEnabled', c.config -> 'aiEnabled'
    ))
  )
  FROM public.channels AS c
  WHERE c.type = 'website'
    AND c.status = 'connected'
    AND c.config ->> 'widgetKey' = p_widget_key
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.poll_widget_messages(
  p_widget_key TEXT,
  p_visitor_id TEXT,
  p_after_id BIGINT DEFAULT 0
)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(message_row) ORDER BY message_row.id), '[]'::jsonb)
  FROM (
    SELECT m.id, m.workspace_id, m.conversation_id, m.channel_id, m.external_id,
           m.direction, m.sender_type, m.sender_id, m.sender_name, m.body, m.attachments,
           m.status, m.sent_at, m.delivered_at, m.read_at, m.edited_at, m.metadata,
           m.created_at, m.updated_at, u.full_name AS sender_display_name,
           u.avatar_url AS sender_display_avatar
    FROM public.messages AS m
    JOIN public.conversations AS c ON c.id = m.conversation_id
    JOIN public.channels AS ch ON ch.id = c.channel_id
    LEFT JOIN public.users AS u ON u.id = m.sender_id
    WHERE ch.type = 'website'
      AND ch.config ->> 'widgetKey' = p_widget_key
      AND c.external_id = p_visitor_id
      AND m.id > coalesce(p_after_id, 0)
    ORDER BY m.id ASC
    LIMIT 100
  ) AS message_row
$$;

CREATE OR REPLACE FUNCTION public.record_inbound_message(
  p_workspace_id BIGINT,
  p_conversation_id BIGINT,
  p_channel_id BIGINT,
  p_external_id TEXT,
  p_sender_name TEXT,
  p_body TEXT,
  p_attachments JSONB,
  p_sent_at TIMESTAMPTZ,
  p_metadata JSONB,
  p_widget_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_message public.messages%ROWTYPE;
BEGIN
  IF p_widget_key IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.channels AS ch
    WHERE ch.id = p_channel_id
      AND ch.workspace_id = p_workspace_id
      AND ch.status IN ('active', 'connected')
      AND ch.config ->> 'widgetKey' = p_widget_key
      AND EXISTS (
        SELECT 1 FROM public.conversations AS c
        WHERE c.id = p_conversation_id
          AND c.workspace_id = p_workspace_id
          AND c.channel_id = p_channel_id
      )
  ) THEN
    RAISE EXCEPTION 'Widget key does not match channel' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.messages (
    workspace_id, conversation_id, channel_id, external_id, direction,
    sender_type, sender_name, body, attachments, sent_at, metadata
  )
  VALUES (
    p_workspace_id, p_conversation_id, p_channel_id, p_external_id, 'inbound',
    'contact', left(p_sender_name, 191), left(p_body, 20000), p_attachments,
    coalesce(p_sent_at, now()), p_metadata
  )
  ON CONFLICT (channel_id, external_id) DO NOTHING
  RETURNING * INTO v_message;

  IF v_message.id IS NULL AND p_external_id IS NOT NULL THEN
    SELECT * INTO v_message
    FROM public.messages AS m
    WHERE m.channel_id = p_channel_id AND m.external_id = p_external_id
    LIMIT 1;
    RETURN jsonb_build_object('duplicate', TRUE, 'message', to_jsonb(v_message));
  END IF;

  UPDATE public.conversations
  SET last_message_at = v_message.sent_at,
      last_message_preview = left(v_message.body, 255),
      last_message_direction = 'inbound',
      unread_count = unread_count + 1,
      status = CASE WHEN status = 'closed' THEN 'open' ELSE status END,
      resolved_at = CASE WHEN status = 'closed' THEN NULL ELSE resolved_at END
  WHERE id = p_conversation_id AND workspace_id = p_workspace_id AND channel_id = p_channel_id;

  RETURN jsonb_build_object('duplicate', FALSE, 'message', to_jsonb(v_message));
END;
$$;

CREATE OR REPLACE FUNCTION public.increment_conversation_ai_messages(
  p_conversation_id BIGINT,
  p_increment INTEGER DEFAULT 1
)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_increment < 0 OR p_increment > 100 THEN
    RAISE EXCEPTION 'Invalid AI message increment' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.conversations WHERE id = p_conversation_id
  ) THEN
    RAISE EXCEPTION 'Conversation not found' USING ERRCODE = 'P0002';
  END IF;
  UPDATE public.conversations
  SET ai_message_count = ai_message_count + p_increment
  WHERE id = p_conversation_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.save_meta_settings(
  p_workspace_id BIGINT,
  p_app_id_encrypted TEXT,
  p_app_secret_encrypted TEXT,
  p_user_id BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF length(p_app_id_encrypted) > 2000 OR length(p_app_secret_encrypted) > 4000 THEN
    RAISE EXCEPTION 'Encrypted Meta setting exceeds the maximum length' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.system_settings (setting_key, setting_value, updated_by)
  VALUES
    ('meta_app_id', p_app_id_encrypted, p_user_id),
    ('meta_app_secret', p_app_secret_encrypted, p_user_id)
  ON CONFLICT (setting_key) DO UPDATE
    SET setting_value = EXCLUDED.setting_value,
        updated_by = EXCLUDED.updated_by,
        updated_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.queue_webhook_event(
  p_workspace_id BIGINT,
  p_event TEXT,
  p_payload JSONB,
  p_max_attempts INTEGER DEFAULT 5
)
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_endpoint public.webhook_endpoints%ROWTYPE;
  v_sequence BIGINT;
  v_queued INTEGER := 0;
BEGIN
  IF p_max_attempts NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'Invalid maximum webhook attempts' USING ERRCODE = '22023';
  END IF;
  FOR v_endpoint IN
    SELECT * FROM public.webhook_endpoints AS endpoint
    WHERE endpoint.workspace_id = p_workspace_id
      AND endpoint.status = 'active'
      AND endpoint.events @> jsonb_build_array(p_event)
    FOR UPDATE
  LOOP
    SELECT coalesce(max(sequence), 0) + 1 INTO v_sequence
    FROM public.webhook_deliveries
    WHERE endpoint_id = v_endpoint.id;
    INSERT INTO public.webhook_deliveries (
      endpoint_id, workspace_id, event, payload, sequence, status,
      attempt, max_attempts, next_attempt_at
    )
    VALUES (
      v_endpoint.id, p_workspace_id, p_event,
      jsonb_build_object('event', p_event, 'createdAt', now(), 'data', p_payload),
      v_sequence, 'pending', 0, p_max_attempts, now()
    );
    v_queued := v_queued + 1;
  END LOOP;
  RETURN v_queued;
END;
$$;

CREATE OR REPLACE VIEW public.vw_conversation_metrics
WITH (security_invoker = true)
AS
SELECT
  c.id AS conversation_id,
  c.workspace_id,
  ch.type AS channel_type,
  c.status,
  c.assignee_id,
  c.created_at,
  c.last_message_at,
  c.first_response_seconds,
  c.ai_handover,
  c.ai_resolved,
  c.resolved_at,
  c.ai_message_count,
  (SELECT count(*) FROM public.messages AS m WHERE m.conversation_id = c.id AND m.direction = 'inbound') AS inbound_messages,
  (SELECT count(*) FROM public.messages AS m WHERE m.conversation_id = c.id AND m.direction = 'outbound') AS outbound_messages
FROM public.conversations AS c
JOIN public.channels AS ch ON ch.id = c.channel_id;
