CREATE FUNCTION public.weshirt_site_store_get_many(p_keys text[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_rows jsonb;
BEGIN
  PERFORM weshirt_site_private.require_service();
  IF p_keys IS NULL OR pg_catalog.cardinality(p_keys) NOT BETWEEN 1 AND 16 OR EXISTS (
    SELECT 1 FROM pg_catalog.unnest(p_keys) AS input(key)
    WHERE key IS NULL OR pg_catalog.octet_length(key) NOT BETWEEN 1 AND 512
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'site_store_invalid_keys';
  END IF;

  WITH matched AS (
    SELECT input.position, entry.key IS NOT NULL AS found, entry.value,
      pg_catalog.octet_length(entry.value::text) AS bytes
    FROM pg_catalog.unnest(p_keys) WITH ORDINALITY AS input(key, position)
    LEFT JOIN weshirt_site_private.entries AS entry
      ON entry.key = input.key COLLATE "C"
      AND (entry.expires_at IS NULL OR entry.expires_at > pg_catalog.statement_timestamp())
  ), sized AS (
    SELECT *, SUM(CASE WHEN bytes <= 76000 THEN bytes + 60 ELSE 0 END)
      OVER (ORDER BY position) AS total_bytes
    FROM matched
  )
  SELECT pg_catalog.jsonb_agg(
    CASE WHEN NOT sized.found THEN pg_catalog.jsonb_build_object('found', false)
         WHEN bytes > 76000 OR total_bytes > 76000 THEN pg_catalog.jsonb_build_object('found', true, 'chunked', true)
         ELSE pg_catalog.jsonb_build_object('found', true, 'value', value) END
    ORDER BY position
  ) INTO v_rows FROM sized;

  RETURN pg_catalog.jsonb_build_object('protocolVersion', 1, 'ok', true, 'result', v_rows);
END;
$function$;

REVOKE ALL ON FUNCTION public.weshirt_site_store_get_many(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.weshirt_site_store_get_many(text[]) TO service_role;
