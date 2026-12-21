-- Fetch every active leg from the same statement snapshot as the order or ping.
CREATE FUNCTION route_loads(rider uuid) RETURNS jsonb
LANGUAGE sql STABLE STRICT AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', o.id,
    'pickup', CASE WHEN o.status = 'READY' THEN jsonb_build_object('lat', r.lat, 'lng', r.lng) END,
    'drop', jsonb_build_object('lat', o.destination[1], 'lng', o.destination[0])
  ) ORDER BY o.updated_at, o.id), '[]'::jsonb)
  FROM orders o JOIN actors r ON r.id=o.restaurant_id
  WHERE o.rider_id=rider AND o.status IN ('READY','PICKED_UP')
$$;
