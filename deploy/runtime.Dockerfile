FROM golang:1.27.4-bookworm AS go-toolchain

FROM super-agent-lab/superagent:trial
USER root
COPY --from=go-toolchain /usr/local/go /usr/local/go
ENV PATH="/usr/local/go/bin:${PATH}:/home/node/go/bin"
RUN printf '%s\n' 'export PATH="/usr/local/go/bin:$PATH:$HOME/go/bin"' > /etc/profile.d/go.sh
COPY linux-status.patch /opt/superagent-trial/linux-status.patch
RUN patch -d /opt/superagent -p1 < /opt/superagent-trial/linux-status.patch
COPY --chmod=0555 gh-agent start-superagent configure-superagent.py /usr/local/bin/
COPY trial.patch.yml /opt/superagent-trial/profile.patch.yml
USER node
WORKDIR /opt/superagent
CMD ["/usr/local/bin/start-superagent"]
