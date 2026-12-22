import hashlib
import logging
import threading

from qdrant_client import QdrantClient
from qdrant_client.models import (
    Distance,
    FieldCondition,
    Filter,
    Fusion,
    FusionQuery,
    MatchAny,
    MatchValue,
    Modifier,
    PayloadSchemaType,
    PointStruct,
    Prefetch,
    SparseVector,
    SparseVectorParams,
    VectorParams,
)

from ..config import settings

logger = logging.getLogger("qdrant")

# Repositories whose chunks may be read when ONE document is asked for by id
# (never rejected or archived).
USABLE_REPOSITORIES = ("pending_review", "reviewer_approved", "certified")


class QdrantService:
    """Qdrant upsert, hybrid search (dense + BM25 + RRF), and repository updates."""

    SEARCHABLE_KEYS = {
        "make", "model", "year", "country", "warrantyType", "vin", "chassisId", "documentId",
        "coverage_id", "coverage_type", "system", "subsystem", "component_group",
        "asset_category", "mileage_limit", "mileage_unit",
    }

    # One client and one collection check per process. Previously every
    # QdrantService() (several per question) opened a new client and made
    # get_collections + get_collection round-trips.
    _shared_client: QdrantClient | None = None
    _shared_hybrid: bool | None = None
    _init_lock = threading.Lock()

    def __init__(self) -> None:
        cls = type(self)
        self.collection = settings.qdrant_collection
        if cls._shared_client is None or cls._shared_hybrid is None:
            with cls._init_lock:
                if cls._shared_client is None:
                    cls._shared_client = QdrantClient(
                        url=settings.qdrant_url,
                        api_key=settings.qdrant_api_key or None,
                        check_compatibility=False,
                    )
                self.client = cls._shared_client
                if cls._shared_hybrid is None:
                    cls._shared_hybrid = self._ensure_collection()
                    self._ensure_payload_indexes()
        self.client = cls._shared_client
        self.hybrid = cls._shared_hybrid

    _PAYLOAD_INDEXES = [
        ("repository", PayloadSchemaType.KEYWORD),
        ("documentId", PayloadSchemaType.KEYWORD),
        ("make", PayloadSchemaType.KEYWORD),
        ("model", PayloadSchemaType.KEYWORD),
        ("year", PayloadSchemaType.INTEGER),
        ("warrantyType", PayloadSchemaType.KEYWORD),
        ("filename", PayloadSchemaType.KEYWORD),
        ("chunkRole", PayloadSchemaType.KEYWORD),
        ("sectionId", PayloadSchemaType.KEYWORD),
        ("parentChunkId", PayloadSchemaType.KEYWORD),
        ("vin", PayloadSchemaType.KEYWORD),
        ("chassisId", PayloadSchemaType.KEYWORD),
        ("coverage_id", PayloadSchemaType.KEYWORD),
        ("coverage_type", PayloadSchemaType.KEYWORD),
        ("system", PayloadSchemaType.KEYWORD),
        ("subsystem", PayloadSchemaType.KEYWORD),
        ("component_group", PayloadSchemaType.KEYWORD),
        ("coverageCodes", PayloadSchemaType.KEYWORD),
        ("chunkType", PayloadSchemaType.KEYWORD),
        ("pageNumber", PayloadSchemaType.INTEGER),
    ]

    def _ensure_payload_indexes(self) -> None:
        """Idempotent; also adds indexes introduced after a collection was created."""
        for field_name, schema in self._PAYLOAD_INDEXES:
            try:
                self.client.create_payload_index(
                    collection_name=self.collection,
                    field_name=field_name,
                    field_schema=schema,
                )
            except Exception:  # already exists, or not supported for this field
                pass

    def _ensure_collection(self) -> bool:
        """Create hybrid collection if missing; detect legacy single-vector collections."""
        existing = [item.name for item in self.client.get_collections().collections]
        if self.collection not in existing:
            logger.info("Creating hybrid collection '%s' (dense + bm25_sparse)", self.collection)
            self.client.create_collection(
                collection_name=self.collection,
                vectors_config={
                    "dense": VectorParams(size=settings.embedding_dims, distance=Distance.COSINE),
                },
                sparse_vectors_config={
                    "bm25_sparse": SparseVectorParams(modifier=Modifier.IDF),
                },
            )
            return True

        info = self.client.get_collection(self.collection)
        params = getattr(info.config, "params", None)
        sparse = getattr(params, "sparse_vectors", None) if params else None
        if sparse:
            logger.info("Collection '%s' uses hybrid vectors", self.collection)
            return True

        logger.warning(
            "Collection '%s' uses legacy single-vector schema. "
            "Hybrid search disabled until collection is recreated and documents re-ingested.",
            self.collection,
        )
        return False

    def delete_document_points(self, document_id: str) -> None:
        """Remove ALL points for a document before re-upserting.

        Prevents orphan chunks when the new chunk count is smaller than the old
        one (point IDs are deterministic md5(documentId-idx), so a shrink would
        otherwise leave dangling high-index points)."""
        try:
            from qdrant_client.models import FilterSelector

            self.client.delete(
                collection_name=self.collection,
                points_selector=FilterSelector(
                    filter=Filter(
                        must=[FieldCondition(key="documentId", match=MatchValue(value=document_id))]
                    )
                ),
            )
            logger.info("Deleted existing points for doc %s", document_id)
        except Exception as exc:
            logger.warning("delete_document_points failed for %s: %s", document_id, exc)

    def upsert_chunks(self, document_id: str, chunks_with_metadata: list[dict]) -> None:
        self.delete_document_points(document_id)
        points: list[PointStruct] = []
        for idx, chunk in enumerate(chunks_with_metadata):
            payload = {k: v for k, v in chunk.items() if k not in ("vector", "sparse_vector")}
            dense_vec = chunk.get("vector") or []

            if self.hybrid:
                sparse_vec = chunk.get("sparse_vector")
                if sparse_vec is None:
                    sparse_vec = SparseVector(indices=[0], values=[0.001])
                point_id = int(hashlib.md5(f"{document_id}-{idx}".encode()).hexdigest()[:12], 16)
                points.append(
                    PointStruct(
                        id=point_id,
                        vector={"dense": dense_vec, "bm25_sparse": sparse_vec},
                        payload=payload,
                    )
                )
            else:
                points.append(
                    PointStruct(
                        id=abs(hash(f"{document_id}-{idx}")) % (10**12),
                        vector=dense_vec,
                        payload=payload,
                    )
                )

        # Batches keep each request well under Qdrant's 32 MB request limit
        # (a 100-page PDF gives several hundred 1536-float points).
        for start in range(0, len(points), 128):
            self.client.upsert(collection_name=self.collection, points=points[start:start + 128], wait=True)
        if points:
            logger.info("Upserted %d points for doc %s (hybrid=%s)", len(points), document_id, self.hybrid)

    def _build_filter(self, filters: dict | None) -> Filter:
        filters = filters or {}

        # When documentId is present, it's the most specific filter — skip everything else.
        # A named document may also be a live upload still in review: the backend only
        # sends its id to its uploader or to staff.
        if filters.get("documentId"):
            return Filter(must=[
                FieldCondition(key="repository", match=MatchAny(any=list(USABLE_REPOSITORIES))),
                FieldCondition(key="documentId", match=MatchValue(value=filters["documentId"])),
            ])

        conditions = [FieldCondition(key="repository", match=MatchValue(value="certified"))]

        # When VIN or chassisId is present, they're sufficient to identify the document.
        # Skip make/model/year/country/warrantyType to avoid false-zero AND mismatches
        # (e.g. warrantyType "standard engine" is not stored on chunk payloads).
        has_vin = filters.get("vin") is not None
        has_chassis = filters.get("chassisId") is not None

        for key, value in filters.items():
            if key not in self.SEARCHABLE_KEYS or value is None:
                continue
            # When VIN/chassis present, skip redundant filters
            if (has_vin or has_chassis) and key in (
                "make",
                "model",
                "year",
                "country",
                "warrantyType",
            ):
                continue
            if isinstance(value, float) and value.is_integer():
                value = int(value)
            if not isinstance(value, (str, int, bool)):
                continue
            conditions.append(FieldCondition(key=key, match=MatchValue(value=value)))
        return Filter(must=conditions)

    def hybrid_search(
        self,
        dense_vector: list[float],
        sparse_vector: SparseVector,
        filters: dict | None = None,
        top_k: int = 10,
        prefetch_limit: int = 50,
    ) -> list:
        query_filter = self._build_filter(filters)
        results = self.client.query_points(
            collection_name=self.collection,
            prefetch=[
                Prefetch(
                    query=dense_vector,
                    using="dense",
                    limit=prefetch_limit,
                    filter=query_filter,
                ),
                Prefetch(
                    query=sparse_vector,
                    using="bm25_sparse",
                    limit=prefetch_limit,
                    filter=query_filter,
                ),
            ],
            query=FusionQuery(fusion=Fusion.RRF),
            limit=top_k,
            with_payload=True,
        )
        return results.points

    def legacy_search(self, query_vector: list[float], filters: dict | None, top_k: int) -> list:
        response = self.client.query_points(
            collection_name=self.collection,
            query=query_vector,
            query_filter=self._build_filter(filters),
            limit=top_k,
            with_payload=True,
        )
        return response.points

    def update_repository(self, document_id: str, new_repo: str) -> int:
        document_filter = Filter(
            must=[FieldCondition(key="documentId", match=MatchValue(value=document_id))]
        )
        self.client.set_payload(
            collection_name=self.collection,
            payload={"repository": new_repo},
            points=document_filter,
            wait=True,
        )
        counted = self.client.count(
            collection_name=self.collection,
            count_filter=Filter(
                must=[
                    FieldCondition(key="documentId", match=MatchValue(value=document_id)),
                    FieldCondition(key="repository", match=MatchValue(value=new_repo)),
                ]
            ),
            exact=True,
        )
        return counted.count

    def update_vehicle_payload(self, document_id: str, payload: dict) -> int:
        """Overwrite vehicle fields on every point of a document. Returns the point count."""
        document_filter = Filter(
            must=[FieldCondition(key="documentId", match=MatchValue(value=document_id))]
        )
        counted = self.client.count(
            collection_name=self.collection, count_filter=document_filter, exact=True
        ).count
        if counted:
            self.client.set_payload(
                collection_name=self.collection,
                payload=payload,
                points=document_filter,
                wait=True,
            )
        return counted
