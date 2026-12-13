package herdrapi

// AgentTranscriptImageParams are the parameters for `agent.transcript.image`
// (`herdr#896`, advertised via `capabilities.transcript_images`).
type AgentTranscriptImageParams struct {
	Target    string               `json:"target"`
	Path      string               `json:"path"`
	Topic     *string              `json:"topic,omitempty"`
	Subagent  *string              `json:"subagent,omitempty"`
	Review    *string              `json:"review,omitempty"`
	Thumbnail *GramThumbnailParams `json:"thumbnail,omitempty"`
	Offset    *uint64              `json:"offset,omitempty"`
}

// ResponseResultTranscriptImageThumbnail is `agent.transcript.image` with
// `thumbnail` set: a JPEG preview of an image referenced in an assistant reply.
type ResponseResultTranscriptImageThumbnail struct {
	Type          string `json:"type"`
	Name          string `json:"name"`
	Mime          string `json:"mime"`
	Size          uint64 `json:"size"`
	SHA256        string `json:"sha256"`
	Width         uint32 `json:"width"`
	Height        uint32 `json:"height"`
	ThumbnailSize uint64 `json:"thumbnail_size"`
	DataBase64    string `json:"data_base64"`
}

// ResponseResultTranscriptImageChunk is `agent.transcript.image` without
// `thumbnail`: one bounded chunk (<= 512 KiB decoded) of a referenced reply image.
type ResponseResultTranscriptImageChunk struct {
	Type       string `json:"type"`
	Name       string `json:"name"`
	Mime       string `json:"mime"`
	Size       uint64 `json:"size"`
	SHA256     string `json:"sha256"`
	Offset     uint64 `json:"offset"`
	DataBase64 string `json:"data_base64"`
}
