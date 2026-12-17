package node

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"fmt"
	"io"
	"math/big"
	"strings"
	"sync"
	"time"
)

func generateKey() (ed25519.PrivateKey, error) {
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return key, nil
}

// selfSignedCertificate wraps the identity key in the certificate form the
// router expects. The certificate only matters for TLS links, which browsers
// cannot open; it exists because core.New takes the node key this way.
func selfSignedCertificate(key ed25519.PrivateKey) (*tls.Certificate, error) {
	public := key.Public().(ed25519.PublicKey)
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: hex.EncodeToString(public)},
		NotBefore:    time.Now(),
		NotAfter:     time.Date(9999, time.December, 31, 23, 59, 59, 0, time.UTC),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, public, key)
	if err != nil {
		return nil, err
	}
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}

// logger satisfies core.Logger. Every line goes to the Log callback.
type logger struct{ fn Log }

func newLogger(fn Log) *logger {
	if fn == nil {
		fn = func(string, string) {}
	}
	return &logger{fn: fn}
}

func (l *logger) Printf(format string, a ...any) { l.fn("info", fmt.Sprintf(format, a...)) }
func (l *logger) Println(a ...any)               { l.fn("info", strings.TrimSpace(fmt.Sprintln(a...))) }
func (l *logger) Infof(format string, a ...any)  { l.fn("info", fmt.Sprintf(format, a...)) }
func (l *logger) Infoln(a ...any)                { l.fn("info", strings.TrimSpace(fmt.Sprintln(a...))) }
func (l *logger) Warnf(format string, a ...any)  { l.fn("warn", fmt.Sprintf(format, a...)) }
func (l *logger) Warnln(a ...any)                { l.fn("warn", strings.TrimSpace(fmt.Sprintln(a...))) }
func (l *logger) Errorf(format string, a ...any) { l.fn("error", fmt.Sprintf(format, a...)) }
func (l *logger) Errorln(a ...any)               { l.fn("error", strings.TrimSpace(fmt.Sprintln(a...))) }
func (l *logger) Debugf(format string, a ...any) { l.fn("debug", fmt.Sprintf(format, a...)) }
func (l *logger) Debugln(a ...any)               { l.fn("debug", strings.TrimSpace(fmt.Sprintln(a...))) }
func (l *logger) Traceln(a ...any)               { l.fn("debug", strings.TrimSpace(fmt.Sprintln(a...))) }

// writer adapts the callback to io.Writer for the standard logger.
func (l *logger) writer(level string) io.Writer {
	return &lineWriter{fn: l.fn, level: level}
}

// lineWriter forwards complete lines to a Log callback.
type lineWriter struct {
	fn    Log
	level string

	mu  sync.Mutex
	buf []byte
}

func (w *lineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexByte(w.buf, '\n')
		if i < 0 {
			break
		}
		w.fn(w.level, string(bytes.TrimRight(w.buf[:i], "\r")))
		w.buf = w.buf[i+1:]
	}
	return len(p), nil
}
